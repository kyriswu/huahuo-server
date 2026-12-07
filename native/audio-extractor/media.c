#define _POSIX_C_SOURCE 200809L
#include "media.h"

#include <errno.h>
#include <stdbool.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/intreadwrite.h>
#include <libswresample/swresample.h>

#define CHUNK 65536
#define INVALID AVERROR_INVALIDDATA
#define TRY(call)                                                                                      \
    do {                                                                                               \
        int err_ = (call);                                                                             \
        if (err_ < 0)                                                                                  \
            return err_;                                                                               \
    } while (0)

/* Independent offsets: the descriptors are shared with the supervisor.
 * Bound every write, including header rewrites done by av_write_trailer. */
typedef struct {
    int fd, error;
    int64_t position, size, limit;
    AVIOContext *pb;
} File;

static int read_bytes(void *opaque, uint8_t *buf, int n) {
    File *f = opaque;
    if (f->position >= f->size)
        return AVERROR_EOF;
    n = FFMIN(n, f->size - f->position);
    ssize_t count;
    do {
        count = pread(f->fd, buf, n, f->position);
    } while (count < 0 && errno == EINTR);
    if (count < 0)
        return f->error = AVERROR(errno);
    if (!count)
        return AVERROR_EOF;
    f->position += count;
    return (int)count;
}

static int write_bytes(void *opaque, uint8_t *buf, int n) {
    File *f = opaque;
    if (n > f->limit - f->position)
        return f->error = AVERROR(EFBIG);
    int offset = 0;
    while (offset < n) {
        ssize_t k = pwrite(f->fd, buf + offset, n - offset, f->position);
        if (k < 0 && errno == EINTR)
            continue;
        if (k <= 0)
            return f->error = k ? AVERROR(errno) : AVERROR(EIO);
        offset += (int)k;
        f->position += k;
    }
    if (f->position > f->size)
        f->size = f->position;
    return n;
}

static int64_t seek_file(void *opaque, int64_t offset, int whence) {
    File *f = opaque;
    int64_t base;
    switch (whence & ~AVSEEK_FORCE) {
    case AVSEEK_SIZE:
        return f->size;
    case SEEK_SET:
        base = 0;
        break;
    case SEEK_CUR:
        base = f->position;
        break;
    case SEEK_END:
        base = f->size;
        break;
    default:
        return AVERROR(EINVAL);
    }
    if (offset < -base || offset > f->limit - base)
        return AVERROR(EINVAL);
    return f->position = base + offset;
}

static int make_io(File *f, bool write) {
    uint8_t *buf = av_malloc(CHUNK);
    if (!buf)
        return AVERROR(ENOMEM);
    f->pb = avio_alloc_context(buf, CHUNK, write, f, write ? NULL : read_bytes,
                               write ? write_bytes : NULL, seek_file);
    if (!f->pb) {
        av_free(buf);
        return AVERROR(ENOMEM);
    }
    return 0;
}

static void close_io(File *f) {
    if (!f->pb)
        return;
    av_freep(&f->pb->buffer);
    avio_context_free(&f->pb);
}

static int reject_open(AVFormatContext *ctx, AVIOContext **pb, const char *url, int flags,
                       AVDictionary **options) {
    (void)ctx;
    (void)pb;
    (void)url;
    (void)flags;
    (void)options;
    return AVERROR(EPERM);
}

typedef struct {
    File input, output;
    AVFormatContext *src, *dst;
    AVStream *audio, *out;
    AVCodecContext *decoder, *encoder;
    SwrContext *swr;
    AVPacket *packet, *encoded;
    AVFrame *decoded, *converted;
    AVChannelLayout input_layout;
    int input_rate, input_format;
    int64_t samples;
    bool trim_edit;
} Conversion;

static int open_input(Conversion *c) {
    const AVInputFormat *mov = av_find_input_format("mov");
    if (!mov)
        return AVERROR_DEMUXER_NOT_FOUND;
    TRY(make_io(&c->input, false));

    AVFormatContext *src = c->src = avformat_alloc_context();
    if (!src)
        return AVERROR(ENOMEM);
    src->pb = c->input.pb;
    src->flags |= AVFMT_FLAG_CUSTOM_IO;
    src->io_open = reject_open;
    src->max_streams = 64;
    src->probesize = 4 * 1024 * 1024;
    src->max_analyze_duration = 5 * AV_TIME_BASE;
    TRY(avformat_open_input(&c->src, NULL, mov, NULL));

    src = c->src;
    for (unsigned i = 0; i < src->nb_streams; ++i) {
        AVStream *s = src->streams[i];
        if (s->codecpar->codec_type != AVMEDIA_TYPE_AUDIO || s->codecpar->codec_id != AV_CODEC_ID_AAC)
            continue;
        if (!c->audio || ((s->disposition & AV_DISPOSITION_DEFAULT) &&
                         !(c->audio->disposition & AV_DISPOSITION_DEFAULT)))
            c->audio = s;
    }
    if (!c->audio)
        return INVALID;
    for (unsigned i = 0; i < src->nb_streams; ++i)
        if (src->streams[i] != c->audio)
            src->streams[i]->discard = AVDISCARD_ALL;
    TRY(avformat_find_stream_info(src, NULL));
    return 0;
}

static bool valid_parameters(int rate, AVChannelLayout layout) {
    return rate > 0 && rate <= 192000 && layout.nb_channels > 0 && layout.nb_channels <= 8;
}

static int open_codecs(Conversion *c) {
    const AVCodec *aac = avcodec_find_decoder(AV_CODEC_ID_AAC);
    const AVCodec *pcm = avcodec_find_encoder(AV_CODEC_ID_PCM_S16LE);
    if (!aac || !pcm)
        return AVERROR(ENOSYS);

    AVCodecContext *dec = c->decoder = avcodec_alloc_context3(aac);
    AVCodecContext *enc = c->encoder = avcodec_alloc_context3(pcm);
    c->packet = av_packet_alloc();
    c->encoded = av_packet_alloc();
    c->decoded = av_frame_alloc();
    c->converted = av_frame_alloc();
    if (!dec || !enc || !c->packet || !c->encoded || !c->decoded || !c->converted)
        return AVERROR(ENOMEM);

    AVCodecParameters *par = c->audio->codecpar;
    if (!valid_parameters(par->sample_rate, par->ch_layout))
        return INVALID;
    TRY(avcodec_parameters_to_context(dec, par));
    dec->pkt_timebase = c->audio->time_base;
    dec->thread_count = 1;
    dec->err_recognition = AV_EF_EXPLODE;
    TRY(avcodec_open2(dec, aac, NULL));
    if (!valid_parameters(dec->sample_rate, dec->ch_layout))
        return INVALID;
    if (dec->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC)
        av_channel_layout_default(&dec->ch_layout, dec->ch_layout.nb_channels);

    enc->thread_count = 1;
    enc->sample_fmt = AV_SAMPLE_FMT_S16;
    enc->sample_rate = OUTPUT_RATE;
    enc->time_base = (AVRational){1, OUTPUT_RATE};
    av_channel_layout_default(&enc->ch_layout, 1);
    TRY(avcodec_open2(enc, pcm, NULL));
    c->input_rate = dec->sample_rate;
    c->input_format = dec->sample_fmt;
    TRY(av_channel_layout_copy(&c->input_layout, &dec->ch_layout));
    TRY(swr_alloc_set_opts2(&c->swr, &enc->ch_layout, enc->sample_fmt, enc->sample_rate,
                            &c->input_layout, c->input_format, c->input_rate, 0, NULL));
    return swr_init(c->swr);
}

static int open_output(Conversion *c) {
    TRY(avformat_alloc_output_context2(&c->dst, NULL, "wav", NULL));
    TRY(make_io(&c->output, true));
    c->dst->flags |= AVFMT_FLAG_CUSTOM_IO;
    c->dst->pb = c->output.pb;
    c->dst->io_open = reject_open;

    c->out = avformat_new_stream(c->dst, NULL);
    if (!c->out)
        return AVERROR(ENOMEM);
    c->out->time_base = c->encoder->time_base;
    TRY(avcodec_parameters_from_context(c->out->codecpar, c->encoder));
    return avformat_write_header(c->dst, NULL);
}

static int encode(Conversion *c, AVFrame *frame) {
    TRY(avcodec_send_frame(c->encoder, frame));
    for (;;) {
        int rc = avcodec_receive_packet(c->encoder, c->encoded);
        if (rc == (frame ? AVERROR(EAGAIN) : AVERROR_EOF))
            return 0;
        TRY(rc);
        c->encoded->stream_index = c->out->index;
        av_packet_rescale_ts(c->encoded, c->encoder->time_base, c->out->time_base);
        rc = av_write_frame(c->dst, c->encoded);
        av_packet_unref(c->encoded);
        TRY(rc);
        TRY(c->output.error);
    }
}

static int convert(Conversion *c, const AVFrame *input) {
    int count = input ? input->nb_samples : 0;
    int capacity = swr_get_out_samples(c->swr, count);
    TRY(capacity);
    if (capacity > 1048576)
        return INVALID;
    capacity = FFMAX(capacity, 1);

    AVFrame *out = c->converted;
    av_frame_unref(out);
    out->format = c->encoder->sample_fmt;
    out->sample_rate = OUTPUT_RATE;
    out->nb_samples = capacity;
    TRY(av_channel_layout_copy(&out->ch_layout, &c->encoder->ch_layout));
    TRY(av_frame_get_buffer(out, 0));

    int got = swr_convert(c->swr, out->extended_data, capacity,
                          input ? (const uint8_t **)input->extended_data : NULL, count);
    TRY(got);
    if (!got)
        return 0;

    out->nb_samples = got;
    out->pts = c->samples;
    c->samples += got;
    if (c->samples > (MAX_DURATION_MS / 1000LL) * OUTPUT_RATE)
        return INVALID;
    TRY(encode(c, out));
    return got;
}

/* MOV edit-list preroll can already be in the upsampled HE-AAC clock.
 * libavcodec 59 multiplies start skip by two for SBR. When the packet's
 * skip exactly matches the edit in output samples, use the MP4 timeline
 * instead. Leave other skip data (especially end padding) to the decoder. */
static void check_he_preroll(Conversion *c, AVPacket *packet) {
    const AVStream *st = c->audio;
    if (st->codecpar->profile != FF_PROFILE_AAC_HE && st->codecpar->profile != FF_PROFILE_AAC_HE_V2)
        return;
    if (packet->pts == AV_NOPTS_VALUE || st->start_time == AV_NOPTS_VALUE || packet->pts >= st->start_time)
        return;
    size_t size;
    uint8_t *side = av_packet_get_side_data(packet, AV_PKT_DATA_SKIP_SAMPLES, &size);
    if (!side || size < 10 || !AV_RL32(side))
        return;
    int64_t preroll = av_rescale_q(av_sat_sub64(st->start_time, packet->pts), st->time_base,
                                   (AVRational){1, c->input_rate});
    if (preroll == AV_RL32(side)) {
        AV_WL32(side, 0);
        c->trim_edit = true;
    }
}

static int trim_edit_frame(const Conversion *c, AVFrame *f) {
    if (f->pts == AV_NOPTS_VALUE)
        return INVALID;
    AVRational clock = {1, f->sample_rate};
    int64_t position = av_rescale_q(av_sat_sub64(f->pts, c->audio->start_time), c->audio->time_base, clock);
    int count = f->nb_samples;
    if (position <= -count)
        return 0;
    int first = position < 0 ? (int)-position : 0;
    if (c->audio->duration != AV_NOPTS_VALUE) {
        int64_t end = av_rescale_q(c->audio->duration, c->audio->time_base, clock);
        if (position >= end)
            return 0;
        count = FFMIN(count, av_sat_sub64(end, position));
    }
    count -= first;
    if (count > 0 && first) {
        TRY(av_frame_make_writable(f));
        TRY(av_samples_copy(f->extended_data, f->extended_data, 0, first, count,
                            f->ch_layout.nb_channels, f->format));
    }
    return count;
}

static int decode(Conversion *c, AVPacket *packet) {
    if (packet)
        check_he_preroll(c, packet);
    TRY(avcodec_send_packet(c->decoder, packet));
    for (;;) {
        AVFrame *f = c->decoded;
        int rc = avcodec_receive_frame(c->decoder, f);
        if (rc == (packet ? AVERROR(EAGAIN) : AVERROR_EOF))
            return 0;
        TRY(rc);

        if (f->decode_error_flags || (f->flags & AV_FRAME_FLAG_CORRUPT) || f->nb_samples < 1 ||
            f->sample_rate != c->input_rate || f->format != c->input_format ||
            f->ch_layout.nb_channels != c->input_layout.nb_channels ||
            (f->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC &&
             av_channel_layout_compare(&c->input_layout, &f->ch_layout)))
            return INVALID;
        if (c->trim_edit) {
            int count = trim_edit_frame(c, f);
            TRY(count);
            f->nb_samples = count;
        }
        if (f->nb_samples)
            TRY(convert(c, f));
        av_frame_unref(f);
    }
}

static int process(Conversion *c) {
    TRY(open_input(c));
    /* Guard against an ordinary EOF from an obviously truncated input. */
    int64_t declared_samples = av_rescale_q(c->audio->duration, c->audio->time_base,
                                             (AVRational){1, OUTPUT_RATE});
    if (declared_samples > (MAX_DURATION_MS / 1000LL) * OUTPUT_RATE)
        return INVALID;

    TRY(open_codecs(c));
    TRY(open_output(c));
    for (;;) {
        int rc = av_read_frame(c->src, c->packet);
        if (rc == AVERROR_EOF)
            break;
        TRY(rc);
        if (c->packet->stream_index == c->audio->index) {
            if ((c->packet->flags & AV_PKT_FLAG_CORRUPT) ||
                av_packet_get_side_data(c->packet, AV_PKT_DATA_ENCRYPTION_INFO, NULL))
                return INVALID;
            TRY(decode(c, c->packet));
        }
        av_packet_unref(c->packet);
    }
    TRY(c->input.error);
    TRY(decode(c, NULL));
    int left;
    do {
        left = convert(c, NULL);
        TRY(left);
    } while (left);
    TRY(encode(c, NULL));
    if (!c->samples || (declared_samples > 0 && declared_samples - c->samples > OUTPUT_RATE / 10))
        return INVALID;

    TRY(av_write_trailer(c->dst));
    avio_flush(c->output.pb);
    TRY(c->output.error);
    TRY(c->output.pb->error);
    return c->output.size > c->samples * 2 ? 0 : INVALID;
}

int extract_aac_wav(int input, int64_t input_size, int output) {
    Conversion c = {
        .input = {.fd = input, .size = input_size, .limit = input_size},
        .output = {.fd = output, .limit = MAX_OUTPUT_BYTES},
    };
    int rc = process(&c);
    avformat_close_input(&c.src);
    avformat_free_context(c.dst);
    avcodec_free_context(&c.decoder);
    avcodec_free_context(&c.encoder);
    av_packet_free(&c.packet);
    av_packet_free(&c.encoded);
    av_frame_free(&c.decoded);
    av_frame_free(&c.converted);
    swr_free(&c.swr);
    av_channel_layout_uninit(&c.input_layout);
    close_io(&c.input);
    close_io(&c.output);
    return rc;
}
