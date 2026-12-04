#define _POSIX_C_SOURCE 200809L
#include "app.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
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

static int open_media(AVFormatContext **fmt, File *f, const char *demux) {
    const AVInputFormat *type = av_find_input_format(demux);
    if (!type)
        return AVERROR_DEMUXER_NOT_FOUND;
    TRY(make_io(f, false));
    AVFormatContext *ctx = *fmt = avformat_alloc_context();
    if (!ctx)
        return AVERROR(ENOMEM);
    ctx->pb = f->pb;
    ctx->flags |= AVFMT_FLAG_CUSTOM_IO;
    ctx->io_open = reject_open;
    ctx->max_streams = 64;
    ctx->probesize = 4 * 1024 * 1024;
    ctx->max_analyze_duration = 5 * AV_TIME_BASE;
    TRY(avformat_open_input(fmt, NULL, type, NULL));
    return avformat_find_stream_info(*fmt, NULL);
}

typedef struct {
    const char *mux, *demux, *ext, *mime;
    enum AVCodecID codec;
} Format;

static const Format aac = {"ipod", "mov", "m4a", "audio/mp4", AV_CODEC_ID_AAC};
static const Format mp3 = {"mp3", "mp3", "mp3", "audio/mpeg", AV_CODEC_ID_MP3};
static const Format flac = {"flac", "flac", "flac", "audio/flac", AV_CODEC_ID_FLAC};
static const Format wav = {"wav", "wav", "wav", "audio/wav", AV_CODEC_ID_PCM_S16LE};

typedef struct {
    const Options *opt;
    Media *result;
    const Format *format;
    File input, output, check;
    AVFormatContext *src, *dst, *verify;
    AVStream *audio, *out;
    AVCodecContext *decoder, *encoder;
    AVPacket *packet, *encoded;
    AVFrame *decoded, *converted, *frame;
    SwrContext *swr;
    AVChannelLayout input_layout;
    int input_rate, input_format;
    AVAudioFifo *fifo;
    int64_t packets, samples, video_us, first_us, next_us, origin;
    bool aligned;
} MediaJob;

static int fail(MediaJob *j, const char *code) {
    snprintf(j->result->error, sizeof(j->result->error), "%s", code);
    return INVALID;
}

/* Clamp untrusted timestamps before subtraction to avoid signed overflow. */
static int64_t micros(int64_t t, AVRational base) {
    if (t == AV_NOPTS_VALUE || base.num <= 0 || base.den <= 0)
        return AV_NOPTS_VALUE;
    int64_t v = av_rescale_q(t, base, AV_TIME_BASE_Q);
    return (v < -INT64_MAX / 8 || v > INT64_MAX / 8) ? AV_NOPTS_VALUE : v;
}

static int pick_audio(MediaJob *j) {
    int track = 0, videos = 0;
    for (unsigned i = 0; i < j->src->nb_streams; ++i) {
        AVStream *s = j->src->streams[i];
        if (s->codecpar->codec_type == AVMEDIA_TYPE_VIDEO &&
            !(s->disposition & AV_DISPOSITION_ATTACHED_PIC)) {
            ++videos;
            j->video_us = micros(s->start_time, s->time_base);
        }
        if (s->codecpar->codec_type != AVMEDIA_TYPE_AUDIO)
            continue;
        bool select = j->opt->track == track;
        if (j->opt->track < 0)
            select = !j->audio || ((s->disposition & AV_DISPOSITION_DEFAULT) &&
                                   !(j->audio->disposition & AV_DISPOSITION_DEFAULT));
        if (select) {
            j->audio = s;
            j->result->track = track;
        }
        ++track;
    }
    if (!track)
        return fail(j, "NO_AUDIO_TRACK");
    if (!j->audio)
        return fail(j, "AUDIO_TRACK_NOT_FOUND");
    j->aligned = videos == 1 && j->video_us != AV_NOPTS_VALUE;
    for (unsigned i = 0; i < j->src->nb_streams; ++i)
        if (j->src->streams[i] != j->audio)
            j->src->streams[i]->discard = AVDISCARD_ALL;

    const AVCodecParameters *par = j->audio->codecpar;
    if (par->ch_layout.nb_channels < 1 || par->ch_layout.nb_channels > 8 || par->sample_rate < 1 ||
        par->sample_rate > 192000)
        return INVALID;
    if (micros(j->audio->duration, j->audio->time_base) / 1000 > j->opt->max_ms)
        return fail(j, "DURATION_EXCEEDED");

    const Format *copy = NULL;
    if (par->codec_id == AV_CODEC_ID_AAC && par->extradata_size >= 2)
        copy = &aac;
    if (par->codec_id == AV_CODEC_ID_MP3)
        copy = &mp3;
    if (!strcmp(j->opt->profile, "wav_16k_mono"))
        j->format = &wav;
    else if (!strcmp(j->opt->profile, "auto"))
        j->format = copy ? copy : &flac;
    else if (!strcmp(j->opt->profile, "copy") && copy)
        j->format = copy;
    else
        return fail(j, "UNSUPPORTED_COPY");

    j->result->transcoded = j->format != copy;
    return 0;
}

/* All clocks here are relative to the original video. A gap or unknown
 * timestamp makes the offset unsuitable for mapping transcript timestamps. */
static void observe(MediaJob *j, int64_t start, int64_t duration) {
    if (!j->aligned)
        return;
    if (start == AV_NOPTS_VALUE || duration <= 0) {
        j->aligned = false;
        return;
    }
    if (j->first_us == AV_NOPTS_VALUE)
        j->first_us = start;
    else if (llabs(start - j->next_us) > 2000)
        j->aligned = false;
    j->next_us = start + duration;
}

static int copy_packet(MediaJob *j) {
    AVPacket *p = j->packet;
    AVRational tb = j->audio->time_base;
    int64_t pts = micros(p->pts, tb);
    int64_t dur = micros(p->duration, tb);
    observe(j, pts, dur);
    if (j->packets == 1) {
        /* Normalise positive audio starts for a standalone audio file.
         * Preserve priming relative to the stream's presentation start. */
        j->origin = j->audio->start_time;
        if (j->origin == AV_NOPTS_VALUE)
            j->origin = 0;
        size_t n = 0;
        uint8_t *skip = av_packet_get_side_data(p, AV_PKT_DATA_SKIP_SAMPLES, &n);
        if (j->aligned && skip && n >= 10)
            j->first_us += av_rescale(AV_RL32(skip), AV_TIME_BASE, j->audio->codecpar->sample_rate);
        if (j->format == &mp3 || j->first_us == AV_NOPTS_VALUE ||
            micros(j->origin, tb) == AV_NOPTS_VALUE ||
            llabs(j->first_us - micros(j->origin, tb)) > 2000)
            j->aligned = false;
    }
    if (p->pts != AV_NOPTS_VALUE && __builtin_sub_overflow(p->pts, j->origin, &p->pts))
        return INVALID;
    if (p->dts != AV_NOPTS_VALUE && __builtin_sub_overflow(p->dts, j->origin, &p->dts))
        return INVALID;
    if (micros(p->pts, tb) / 1000 > j->opt->max_ms)
        return fail(j, "DURATION_EXCEEDED");
    av_packet_rescale_ts(p, tb, j->out->time_base);
    p->stream_index = 0;
    p->pos = -1;
    return av_interleaved_write_frame(j->dst, p);
}

static int init_codecs(MediaJob *j) {
    const AVCodec *dec = avcodec_find_decoder(j->audio->codecpar->codec_id);
    const AVCodec *enc = avcodec_find_encoder(j->format->codec);
    if (!dec)
        return fail(j, "UNSUPPORTED_CODEC");
    if (!enc)
        return fail(j, "PROCESSING_FAILED");
    AVCodecContext *src = j->decoder = avcodec_alloc_context3(dec);
    AVCodecContext *dst = j->encoder = avcodec_alloc_context3(enc);
    j->decoded = av_frame_alloc();
    j->converted = av_frame_alloc();
    j->frame = av_frame_alloc();
    j->encoded = av_packet_alloc();
    if (!src || !dst || !j->decoded || !j->converted || !j->frame || !j->encoded)
        return AVERROR(ENOMEM);
    TRY(avcodec_parameters_to_context(src, j->audio->codecpar));
    src->pkt_timebase = j->audio->time_base;
    src->thread_count = 1;
    src->err_recognition = AV_EF_EXPLODE;
    TRY(avcodec_open2(src, dec, NULL));
    if (src->sample_rate < 1 || src->sample_rate > 192000 || src->ch_layout.nb_channels < 1 ||
        src->ch_layout.nb_channels > 8)
        return INVALID;
    if (src->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC)
        av_channel_layout_default(&src->ch_layout, src->ch_layout.nb_channels);
    dst->thread_count = 1;
    dst->sample_fmt = AV_SAMPLE_FMT_S16;
    dst->sample_rate = j->format == &wav ? 16000 : src->sample_rate;
    if (j->format == &wav)
        av_channel_layout_default(&dst->ch_layout, 1);
    else
        TRY(av_channel_layout_copy(&dst->ch_layout, &src->ch_layout));
    dst->time_base = (AVRational){1, dst->sample_rate};
    if (j->dst->oformat->flags & AVFMT_GLOBALHEADER)
        dst->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    TRY(avcodec_open2(dst, enc, NULL));
    j->out->time_base = dst->time_base;
    TRY(avcodec_parameters_from_context(j->out->codecpar, dst));
    TRY(swr_alloc_set_opts2(&j->swr, &dst->ch_layout, dst->sample_fmt, dst->sample_rate,
                            &src->ch_layout, src->sample_fmt, src->sample_rate, 0, NULL));
    TRY(swr_init(j->swr));
    j->fifo = av_audio_fifo_alloc(dst->sample_fmt, dst->ch_layout.nb_channels, 4096);
    return j->fifo ? 0 : AVERROR(ENOMEM);
}

static int allocate_frame(MediaJob *j, AVFrame *f, int samples) {
    av_frame_unref(f);
    f->format = j->encoder->sample_fmt;
    f->sample_rate = j->encoder->sample_rate;
    f->nb_samples = samples;
    TRY(av_channel_layout_copy(&f->ch_layout, &j->encoder->ch_layout));
    return av_frame_get_buffer(f, 0);
}

/* Drain every send completely so the next send cannot stall on EAGAIN. */
static int encode(MediaJob *j, AVFrame *frame) {
    TRY(avcodec_send_frame(j->encoder, frame));
    for (;;) {
        int rc = avcodec_receive_packet(j->encoder, j->encoded);
        if (rc == (frame ? AVERROR(EAGAIN) : AVERROR_EOF))
            return 0;
        TRY(rc);
        av_packet_rescale_ts(j->encoded, j->encoder->time_base, j->out->time_base);
        j->encoded->stream_index = 0;
        TRY(av_interleaved_write_frame(j->dst, j->encoded));
        TRY(j->output.error);
    }
}

static int drain_fifo(MediaJob *j, bool last) {
    int size = j->encoder->frame_size;
    if (!size)
        size = 4096; /* PCM accepts variable-size frames. */
    while (av_audio_fifo_size(j->fifo) >= (last ? 1 : size)) {
        int n = FFMIN(size, av_audio_fifo_size(j->fifo));
        TRY(allocate_frame(j, j->frame, n));
        if (av_audio_fifo_read(j->fifo, (void **)j->frame->extended_data, n) != n)
            return INVALID;
        j->frame->pts = j->samples;
        j->samples += n;
        if (av_rescale(j->samples, 1000, j->encoder->sample_rate) > j->opt->max_ms)
            return fail(j, "DURATION_EXCEEDED");
        TRY(encode(j, j->frame));
    }
    return 0;
}

static int convert(MediaJob *j, AVFrame *in) {
    int count = in ? in->nb_samples : 0;
    int capacity = swr_get_out_samples(j->swr, count);
    TRY(capacity);
    if (capacity > 1048576)
        return INVALID;
    TRY(allocate_frame(j, j->converted, FFMAX(capacity, 1)));
    int got = swr_convert(j->swr, j->converted->extended_data, FFMAX(capacity, 1),
                          in ? (const uint8_t **)in->extended_data : NULL, count);
    TRY(got);
    if (got && av_audio_fifo_write(j->fifo, (void **)j->converted->extended_data, got) != got)
        return AVERROR(ENOMEM);
    TRY(drain_fifo(j, false));
    return got;
}

static int decode(MediaJob *j, AVPacket *packet) {
    TRY(avcodec_send_packet(j->decoder, packet));
    for (;;) {
        AVFrame *f = j->decoded;
        int rc = avcodec_receive_frame(j->decoder, f);
        if (rc == (packet ? AVERROR(EAGAIN) : AVERROR_EOF))
            return 0;
        TRY(rc);
        /* Reject format changes instead of feeding incompatible planes into swr. */
        if (f->decode_error_flags || (f->flags & AV_FRAME_FLAG_CORRUPT) || f->nb_samples < 1 ||
            f->sample_rate != j->input_rate || f->format != j->input_format ||
            f->ch_layout.nb_channels != j->input_layout.nb_channels ||
            (f->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC &&
             av_channel_layout_compare(&j->input_layout, &f->ch_layout)))
            return INVALID;
        observe(j, micros(f->pts, j->audio->time_base),
                av_rescale(f->nb_samples, AV_TIME_BASE, f->sample_rate));
        TRY(convert(j, f));
        av_frame_unref(f);
    }
}

static int process(MediaJob *j) {
    TRY(avformat_alloc_output_context2(&j->dst, NULL, j->format->mux, NULL));
    TRY(make_io(&j->output, true));
    j->dst->flags |= AVFMT_FLAG_CUSTOM_IO;
    j->dst->pb = j->output.pb;
    j->dst->io_open = reject_open;
    j->packet = av_packet_alloc();
    j->out = avformat_new_stream(j->dst, NULL);
    if (!j->out || !j->packet)
        return AVERROR(ENOMEM);
    if (j->result->transcoded) {
        TRY(init_codecs(j));
        j->input_rate = j->decoder->sample_rate;
        j->input_format = j->decoder->sample_fmt;
        TRY(av_channel_layout_copy(&j->input_layout, &j->decoder->ch_layout));
    } else {
        TRY(avcodec_parameters_copy(j->out->codecpar, j->audio->codecpar));
        j->out->codecpar->codec_tag = 0;
        j->out->time_base = j->audio->time_base;
    }
    TRY(avformat_write_header(j->dst, NULL));
    for (;;) {
        AVPacket *p = j->packet;
        int rc = av_read_frame(j->src, p);
        if (rc == AVERROR_EOF)
            break;
        TRY(rc);
        if (p->stream_index == j->audio->index) {
            if (p->flags & AV_PKT_FLAG_CORRUPT ||
                av_packet_get_side_data(p, AV_PKT_DATA_ENCRYPTION_INFO, NULL))
                return INVALID;
            ++j->packets;
            if (j->decoder)
                TRY(decode(j, p));
            else
                TRY(copy_packet(j));
            TRY(j->output.error);
        }
        av_packet_unref(p);
    }
    TRY(j->input.error);
    if (j->packets == 0)
        return INVALID;
    if (j->decoder) {
        TRY(decode(j, NULL));
        int n;
        do {
            n = convert(j, NULL);
            TRY(n);
        } while (n);
        TRY(drain_fifo(j, true));
        TRY(encode(j, NULL));
        if (!j->samples)
            return INVALID;
    }
    TRY(av_write_trailer(j->dst));
    avio_flush(j->output.pb);
    TRY(j->output.error);
    return j->output.pb->error;
}

static int check_output(MediaJob *j) {
    j->check.fd = j->output.fd;
    j->check.limit = j->check.size = j->output.size;
    TRY(open_media(&j->verify, &j->check, j->format->demux));
    if (j->verify->nb_streams != 1)
        return INVALID;
    AVStream *s = j->verify->streams[0];
    const AVCodecParameters *got = s->codecpar, *expected = j->out->codecpar;
    if (got->codec_type != AVMEDIA_TYPE_AUDIO || got->codec_id != j->format->codec ||
        got->sample_rate != expected->sample_rate ||
        got->ch_layout.nb_channels != expected->ch_layout.nb_channels)
        return INVALID;
    int64_t count = 0;
    for (;;) {
        int rc = av_read_frame(j->verify, j->packet);
        if (rc == AVERROR_EOF)
            break;
        TRY(rc);
        if (j->packet->flags & AV_PKT_FLAG_CORRUPT)
            return INVALID;
        ++count;
        av_packet_unref(j->packet);
    }
    TRY(j->check.error);
    if (!count || (!j->decoder && count != j->packets))
        return INVALID;
    int64_t duration = micros(s->duration, s->time_base);
    if (duration <= 0)
        return INVALID;
    if (j->decoder && av_rescale_q(s->duration, s->time_base, j->encoder->time_base) != j->samples)
        return INVALID;
    /* Truncated MOV files sometimes yield a normal EOF. Do not silently
     * publish obviously short output when a stream duration was supplied. */
    int64_t original = micros(j->audio->duration, j->audio->time_base);
    if (original > 0 && original - duration > 100000)
        return INVALID;
    j->result->duration_ms = av_rescale(duration, 1, 1000);
    if (!j->result->duration_ms)
        return INVALID;
    if (j->result->duration_ms > j->opt->max_ms)
        return fail(j, "DURATION_EXCEEDED");
    if (j->aligned && j->first_us != AV_NOPTS_VALUE) {
        j->result->has_offset = 1;
        j->result->offset_ms = av_rescale(j->first_us - j->video_us, 1, 1000);
    }
    snprintf(j->result->ext, sizeof(j->result->ext), "%s", j->format->ext);
    snprintf(j->result->mime, sizeof(j->result->mime), "%s", j->format->mime);
    snprintf(j->result->codec, sizeof(j->result->codec), "%s", avcodec_get_name(got->codec_id));
    return 0;
}

static int run_media(MediaJob *j) {
    struct stat st;
    if (fstat(j->input.fd, &st) || st.st_size < 8)
        return INVALID;
    j->input.limit = j->input.size = st.st_size;
    uint8_t magic[4];
    if (pread(j->input.fd, magic, sizeof(magic), 0) != sizeof(magic))
        return INVALID;
    /* Force one of two approved demuxers. Never dispatch arbitrary input
     * to playlist or network-capable demuxers based on filename or content. */
    const char *type = AV_RB32(magic) == 0x1a45dfa3 ? "matroska" : "mov";
    TRY(open_media(&j->src, &j->input, type));
    TRY(pick_audio(j));
    TRY(process(j));
    return check_output(j);
}

void extract(int input, int output, const Options *opt, Media *result) {
    av_log_set_level(AV_LOG_QUIET); /* library diagnostics may contain input metadata */
    memset(result, 0, sizeof(*result));
    MediaJob j = {.opt = opt,
                  .result = result,
                  .first_us = AV_NOPTS_VALUE,
                  .input = {.fd = input},
                  .output = {.fd = output, .limit = opt->max_bytes}};
    int rc = run_media(&j);
    if (rc < 0 && !result->error[0]) {
        if (j.output.error == AVERROR(EFBIG))
            fail(&j, "OUTPUT_TOO_LARGE");
        else if (j.output.error || j.check.error || j.input.error)
            fail(&j, "IO_ERROR");
        else if (rc == AVERROR(ENOMEM))
            fail(&j, "PROCESSING_FAILED");
        else
            fail(&j, "INVALID_MEDIA");
    }
    av_channel_layout_uninit(&j.input_layout);
    av_packet_free(&j.packet);
    av_packet_free(&j.encoded);
    av_frame_free(&j.decoded);
    av_frame_free(&j.converted);
    av_frame_free(&j.frame);
    av_audio_fifo_free(j.fifo);
    swr_free(&j.swr);
    avcodec_free_context(&j.decoder);
    avcodec_free_context(&j.encoder);
    avformat_close_input(&j.verify);
    avformat_close_input(&j.src);
    avformat_free_context(j.dst);
    close_io(&j.input);
    close_io(&j.output);
    close_io(&j.check);
}
