-- Account-level positioning. No backfill. The expanded checks scan tasks and scenes.
-- Keep generation disabled until the updated Worker and approved template are ready.
CREATE TABLE public.basic_positioning_questionnaire_versions (
  version text PRIMARY KEY CHECK (length(version) BETWEEN 1 AND 64),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  published_at timestamptz,
  is_current boolean NOT NULL DEFAULT false CHECK (NOT is_current OR published_at IS NOT NULL),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX basic_positioning_one_current
  ON public.basic_positioning_questionnaire_versions (is_current) WHERE is_current;

INSERT INTO public.basic_positioning_questionnaire_versions (version, definition, published_at, is_current)
VALUES ('v1', '{
  "entry": {"id":"business_intro","text":"请描述一下你目前在做的业务。如果还没有业务，也可以直接说明。","required":true,"maxLength":2000},
  "branches": {
    "business": [
      {"id":"customer_region","text":"你的客户主要在哪些地区？","required":true,"maxLength":2000},
      {"id":"product_service","text":"你提供什么产品或服务？","required":true,"maxLength":2000},
      {"id":"served_audience","text":"你主要服务哪些人？","required":true,"maxLength":2000},
      {"id":"sustainable_topics","text":"哪些内容是你能持续讲的？","required":true,"maxLength":2000}
    ],
    "no_business": [
      {"id":"intended_audience","text":"你希望吸引哪些人？","required":true,"maxLength":2000},
      {"id":"content_direction","text":"你想做什么方向的内容？","required":true,"maxLength":2000},
      {"id":"strengths","text":"你擅长什么？","required":true,"maxLength":2000},
      {"id":"interests","text":"你平时关注什么？","required":true,"maxLength":2000},
      {"id":"reading","text":"你常读哪些书？","required":true,"maxLength":2000},
      {"id":"work_history","text":"你有哪些工作经历？","required":true,"maxLength":2000},
      {"id":"education_major","text":"你学过什么专业？","required":true,"maxLength":2000}
    ]
  }
}', now(), true);

CREATE TABLE public.basic_positioning_questionnaires (
  user_id uuid PRIMARY KEY,
  questionnaire_version text NOT NULL,
  business_mode text CHECK (business_mode IN ('business','no_business')),
  current_question_id text,
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'array'),
  deferred_at timestamptz,
  version bigint NOT NULL CHECK (version > 0),
  latest_analysis_id uuid,
  active_analysis_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX basic_positioning_questionnaires_version ON public.basic_positioning_questionnaires (questionnaire_version);

CREATE TABLE public.basic_positioning_analyses (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  questionnaire_revision bigint NOT NULL CHECK (questionnaire_revision > 0),
  questionnaire_version text NOT NULL,
  business_mode text NOT NULL CHECK (business_mode IN ('business','no_business')),
  answers_snapshot jsonb NOT NULL CHECK (jsonb_typeof(answers_snapshot) = 'object'),
  task_id uuid NOT NULL UNIQUE,
  prompt_version text NOT NULL,
  result_schema_version text NOT NULL,
  provider_started_at timestamptz,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (user_id, questionnaire_revision),
  CHECK ((result IS NULL) = (completed_at IS NULL))
);
GRANT SELECT (id, user_id, revoked_at, expires_at, access_expires_at) ON public.user_sessions TO huahuo_worker;
GRANT SELECT ON public.basic_positioning_questionnaire_versions TO huahuo_api;
GRANT SELECT, INSERT, UPDATE (business_mode, current_question_id, answers, deferred_at, version,
  latest_analysis_id, updated_at) ON public.basic_positioning_questionnaires TO huahuo_api;
GRANT SELECT, INSERT ON public.basic_positioning_analyses TO huahuo_api;
GRANT SELECT, UPDATE (provider_started_at, result, completed_at) ON public.basic_positioning_analyses TO huahuo_worker;
GRANT SELECT (user_id, latest_analysis_id), UPDATE (active_analysis_id, updated_at)
  ON public.basic_positioning_questionnaires TO huahuo_worker;

ALTER TABLE public.ai_template_scenes
  DROP CONSTRAINT ai_template_scenes_scene_key_check,
  ADD CONSTRAINT ai_template_scenes_scene_key_check
    CHECK (scene_key IN ('content_asset_outline', 'editor_polish', 'content_asset_insight', 'basic_positioning'));

INSERT INTO public.ai_template_scenes (scene_key, draft) VALUES
('basic_positioning', '{
  "title": "基础定位", "displayLimit": 1,
  "items": [{
    "itemKey": "basic_positioning", "kind": "template", "parentKey": null, "enabled": false,
    "title": "基础定位", "description": "", "icon": "", "prompt": ""
  }]
}');
INSERT INTO public.ai_template_versions (scene_key, revision, catalog)
  SELECT scene_key, published_revision, draft FROM public.ai_template_scenes WHERE scene_key = 'basic_positioning';

ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze')
        THEN workspace_id IS NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
