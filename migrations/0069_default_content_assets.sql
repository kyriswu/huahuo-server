-- Default assets have ordinary per-account metadata and a shared immutable original.
CREATE TABLE public.default_content_asset_files (
  id uuid PRIMARY KEY,
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 120),
  mime_type text NOT NULL,
  file_bytes bytea NOT NULL CHECK (octet_length(file_bytes) BETWEEN 1 AND 8388608),
  size_bytes integer GENERATED ALWAYS AS (octet_length(file_bytes)) STORED,
  content_sha256 text GENERATED ALWAYS AS (encode(sha256(file_bytes), 'hex')) STORED
);

-- Each configured entry points to its latest immutable content ID. Old IDs remain readable.
CREATE TABLE public.default_content_assets (
  id uuid PRIMARY KEY,
  current_version_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.default_content_asset_versions (
  id uuid PRIMARY KEY,
  default_content_asset_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
  asset_kind text NOT NULL CHECK (asset_kind IN ('audio', 'image', 'file', 'creative', 'link')),
  content_markdown text NOT NULL DEFAULT '',
  content_sha256 character(64) NOT NULL CHECK (content_sha256=encode(sha256(convert_to(content_markdown,'UTF8')),'hex')),
  source_url text,
  enabled boolean NOT NULL DEFAULT true,
  file_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((asset_kind IN ('file', 'audio', 'image')) = (file_id IS NOT NULL)),
  CHECK ((asset_kind = 'link') = (source_url IS NOT NULL))
);
CREATE INDEX default_content_asset_versions_history ON public.default_content_asset_versions(default_content_asset_id,created_at DESC,id);

ALTER TABLE public.content_assets ADD COLUMN default_asset_unedited boolean NOT NULL DEFAULT false;
ALTER TABLE public.content_asset_parts ADD COLUMN shared_default_version_id uuid;
ALTER TABLE public.content_asset_parts ADD CONSTRAINT content_asset_parts_default_version_check
  CHECK (shared_default_version_id IS NULL OR (part='raw' AND content_markdown='' AND file_document_id IS NULL AND pending_file_document_id IS NULL));
ALTER TABLE public.resources ADD COLUMN default_asset_file_id uuid;
ALTER TABLE public.resources ADD CONSTRAINT resources_default_asset_file_check
  CHECK ((storage_driver = 'postgres') = (default_asset_file_id IS NOT NULL));
CREATE INDEX resources_default_asset_file ON public.resources(default_asset_file_id) WHERE default_asset_file_id IS NOT NULL;

-- Read the current part normally, resolving a shared raw body at the read boundary.
CREATE VIEW public.content_asset_read_parts WITH (security_invoker=true) AS
SELECT p.part_revision_id,p.content_asset_id,p.part,p.revision,
  coalesce(v.content_markdown,p.content_markdown) AS content_markdown,
  p.content_sha256,p.created_at,p.updated_at,p.file_document_id,p.pending_file_document_id,p.shared_default_version_id
FROM public.content_asset_parts p LEFT JOIN public.default_content_asset_versions v ON v.id=p.shared_default_version_id;

GRANT SELECT ON public.default_content_assets, public.default_content_asset_versions, public.default_content_asset_files TO huahuo_api;
GRANT SELECT ON public.default_content_asset_versions TO huahuo_worker;
GRANT SELECT ON public.content_asset_read_parts TO huahuo_api, huahuo_worker;
GRANT SELECT, INSERT, UPDATE ON public.default_content_assets TO huahuo_admin;
GRANT SELECT, INSERT ON public.default_content_asset_versions, public.default_content_asset_files TO huahuo_admin;

WITH welcome AS (
  SELECT $welcome$# 👋 你好，我是花火，你的 AI 创作搭档

“今天拍什么？感觉能讲的都讲过了。”

“跟客户能聊两小时，一对着镜头就没话了。”

“AI 写的稿子挺顺，可我平时根本不这么说。”

欢迎来到**无限花火**。我帮你从日常对话、收藏的内容和行业热点里找选题，再用你的经历和口吻写成口播稿。

## 01　🎙️ 聊天时的好点子，先录下来

假如你是摄影师，客人一站到镜头前就问，“手往哪儿放？”

**“来，把包换个肩。我就拍你换包那一下。”**

你随口说的这句话，可能正是别人想学的。

- 用手机录下你的回答，或从录音卡同步录音。

- 我来整理逐字稿和智能纲要。点一句话，就能回听原声。

- 想把这段话写成稿子，随时能在**「我的资产」**里找到它。

👉 [看看怎么录音、整理资产](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcnmsSoveFfcylYpvfD4KDqQf)

## 02　📥 导入文件，也能粘贴视频链接

相册里的摆姿示范、电脑传来的拍摄课件、刚刷到的教学视频，都可以放到一起。

- 点首页的**「＋」**，可以添加图片、导入音视频，也可以导入 PDF、Word、PPT、Excel 等文件。

- 点**「粘贴链接」**，可以导入花火支持的平台上的公开文章、图文和视频链接。

- 导入后，在**「我的资产」**里打开这份教程。解析成功后，看看我整理的纲要，或直接问我“哪三个动作最适合新手？”

👉 [看看导入的文件和链接能怎么用](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcnkIV8z3SdJCpqvpjMyhc5kb)

## 03　🌍 去「外部世界」找新灵感

想知道同行最近在聊什么？打开**「外部世界」**，选好你关注的领域。

- 在**「行业动态」**里看近期热点和行业新动向，在**「行业知识」**里读好书和深度长文。

- 读到一篇讲“松弛感”的文章，点**「AI 对话」**就能问我“按文中的方法，怎么帮第一次拍照的客人放松下来？”

- 想留着写稿，点**「沉淀到资产」**。以后打开这份资产，还能接着上次的对话聊。

👉 [看看怎么关注领域、收藏内容](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcnqF79l203QY0xRPFWZt79Mg)

## 04　💡 今天拍什么？看「今日选题」

今天讲“手往哪儿放”，明天讲“眼睛看哪儿”。客人常问的几个问题，就能拍成一个系列。

- 做「基础定位」时，告诉我你做什么、想拍给谁看。看完报告，点**「确认并采用」**。

- 每天早上 7 点，我会结合你的定位、近期热点、观众需求和日常积累，给你推荐选题。

- 点开一道题，看看讲给谁听、为什么值得讲、从哪儿讲起。

👉 [看看「今日选题」怎么用](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcn9LabMHSYYEvz1bhqzQqNn8)

## 05　🧩 用「数字孪生」写得更像你

“借助道具缓解肢体僵硬”和**“来，把包换个肩”**，哪句更像你？

- 在「我的资产」里打开刚才的手机录音，把用途改成**「本人真实信息」**。

- 我会把你的经历、观点和表达习惯整理进「数字孪生」，写稿时用你的例子，按你的口吻讲。

- 别人的教程标成**「仅作参考」**，里面的故事就不会被当成你的亲身经历。

👉 [看看怎么补充或修改「数字孪生」](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcncjVE344HovLtoDhojiEWct)

## 06　✍️ 有了选题，跟我聊出初稿

打开选题或录音，点**「AI 对话」**。比如，听完刚才的录音，你可以这样跟我说。

> “用客人的问题开头，把换包那个动作讲清楚，写成一段 30 秒的口播。保留我的原话。”
>
>

- 开头不够吸引人？接着说“再给我三个开头，后面先别动”。

- 在**「自由创作」**里选中一段，让我帮你扩写，或建议这一段拍什么画面。对比前后两版，满意再点「完成」。

👉 [了解 AI 对话](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcnCLg2s7z9HN2Mq9sT4wTwTh)　·　[看看怎么改稿](https://r1mn4zjib7v.feishu.cn/wiki/YNaww17sjimm1Gkg3OocmANEnik#doxcn1a0Iyyhay2cUMFHWveFDEf)

---

**今天，别人问了你什么？**

打开手机录音，照你当时的说法再答一遍。我们就从这句话开始。
$welcome$::text AS markdown
), original AS (
  INSERT INTO public.default_content_asset_files(id,file_name,mime_type,file_bytes)
  SELECT '5c531280-4fb0-446b-9c4d-e3fd2f912523','你好，我是花火，你的 AI 创作搭档.md','text/markdown',convert_to(markdown,'UTF8') FROM welcome
  RETURNING id
)
INSERT INTO public.default_content_asset_versions(id,default_content_asset_id,title,asset_kind,content_markdown,content_sha256,file_id)
SELECT '8d20da0d-2475-404f-b2d6-67096b8259dd','6cb8fd81-fc2d-4c2c-82e0-4c97352eac3b',
  '你好，我是花火，你的 AI 创作搭档','file',welcome.markdown,encode(sha256(convert_to(welcome.markdown,'UTF8')),'hex'),original.id FROM welcome,original;
INSERT INTO public.default_content_assets(id,current_version_id)
VALUES ('6cb8fd81-fc2d-4c2c-82e0-4c97352eac3b','8d20da0d-2475-404f-b2d6-67096b8259dd');
