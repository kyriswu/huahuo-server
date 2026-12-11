-- Replace the draft flow with complete submissions. The original bank and all analysis
-- snapshots remain immutable. Retire the old API and Worker before upgrading a v1 installation.
ALTER TABLE public.basic_positioning_analyses RENAME COLUMN questionnaire_revision TO version;
ALTER TABLE public.basic_positioning_analyses ADD COLUMN is_active boolean NOT NULL DEFAULT false;
UPDATE public.basic_positioning_analyses a SET is_active=true
  FROM public.basic_positioning_questionnaires q
  WHERE a.user_id=q.user_id AND a.id=q.active_analysis_id AND a.completed_at IS NOT NULL;
ALTER TABLE public.basic_positioning_analyses ADD CONSTRAINT basic_positioning_active_complete
  CHECK (NOT is_active OR completed_at IS NOT NULL);
CREATE UNIQUE INDEX basic_positioning_one_active ON public.basic_positioning_analyses (user_id) WHERE is_active;
GRANT UPDATE (is_active) ON public.basic_positioning_analyses TO huahuo_worker;

UPDATE public.basic_positioning_questionnaire_versions SET is_current=false,updated_at=now() WHERE is_current;
INSERT INTO public.basic_positioning_questionnaire_versions (version,definition,published_at,is_current)
VALUES ('v2','{
  "branches": {
    "business": [
      {"id":"customer_region","title":"你的客户主要在哪里？","description":"可以说说主要服务的城市或地区。","placeholder":"例如：主要服务杭州，也接全国的线上客户。","required":true,"maxLength":2000},
      {"id":"product_service","title":"你提供什么产品或服务？","description":"可以说说你做什么、怎么交付，有什么优势。","placeholder":"例如：帮餐饮店制作短视频，提供策划、拍摄和剪辑服务。","required":true,"maxLength":2000},
      {"id":"desired_customer","title":"你最想服务什么样的客户？","description":"可以说说他们是谁，有什么需求。","placeholder":"例如：想通过短视频获客，但没有拍摄团队的餐饮店老板。","required":true,"maxLength":2000},
      {"id":"sustainable_topics","title":"你能持续分享哪些内容？","description":"想想你的经验里，哪些能帮助这些客户。","placeholder":"例如：餐饮拍摄技巧、门店获客案例、老板出镜方法。","required":true,"maxLength":2000}
    ],
    "no_business": [
      {"id":"intended_audience","title":"你想把内容做给谁看？","description":"说说你想吸引哪些人，还没想好也没关系。","placeholder":"例如：刚入职场、想提升表达能力的年轻人。","required":true,"maxLength":2000},
      {"id":"content_direction","title":"你想做什么内容方向？","description":"说说你想分享的话题，没有方向也可以写“还没想好”。","placeholder":"例如：职场沟通、工作效率和个人成长。","required":true,"maxLength":2000},
      {"id":"strengths","title":"你擅长什么？","description":"可以说说你的技能，或别人经常找你帮忙的事。","placeholder":"例如：整理信息、写作，把复杂的事情讲清楚。","required":true,"maxLength":2000},
      {"id":"interests","title":"你平时关注什么？","description":"哪些话题是你经常看、经常聊的？","placeholder":"例如：心理学、科技产品和个人成长。","required":true,"maxLength":2000},
      {"id":"reading","title":"你平时有阅读习惯吗？","description":"可以分享一两本印象深刻的书，没有也没关系。","placeholder":"例如：《非暴力沟通》，让我更关注沟通和表达。","required":true,"maxLength":2000},
      {"id":"work_history","title":"你之前做过哪些工作？","description":"可以说说岗位、行业，以及主要做过的事。","placeholder":"例如：做过三年产品运营，负责用户活动和内容策划。","required":true,"maxLength":2000},
      {"id":"education_major","title":"你上学时学的是什么专业？","description":"说说专业名称，或主要学习的内容。","placeholder":"例如：新闻传播学，学过采访、写作和视频制作。","required":true,"maxLength":2000}
    ]
  }
}',now(),true);

-- Unsubmitted progress has no consumer in the new flow. No CASCADE.
DROP TABLE public.basic_positioning_questionnaires;
