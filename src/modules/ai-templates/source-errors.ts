export function isTemplateImageFailure(code: string | null) {
  return Boolean(code?.startsWith('AI_TEMPLATE_IMAGE_'));
}

const sourceErrors: Record<string, { status: 400 | 503; message: string }> = {
  AI_TEMPLATE_SOURCE_INVALID: { status: 400, message: '正文为空或超过整理支持的文字长度，请检查原文。' },
  AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED: { status: 400, message: '正文包含暂不支持的图片格式。' },
  AI_TEMPLATE_IMAGE_TOO_LARGE: { status: 400, message: '正文包含超过 20 MiB 的图片。' },
  AI_TEMPLATE_IMAGE_LIMIT_EXCEEDED: { status: 400, message: '正文包含的图片过多，请减少后重试。' },
  AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED: { status: 400, message: '正文包含无法访问的外部图片来源。' },
  AI_TEMPLATE_IMAGE_NOT_FOUND: { status: 400, message: '正文中的原图已无法读取，请检查图片。' },
  AI_TEMPLATE_IMAGE_PUBLIC_URL_UNAVAILABLE: { status: 503, message: '暂时无法生成模型可访问的图片地址，请稍后重试。' },
  AI_TEMPLATE_IMAGE_TIMEOUT: { status: 503, message: '准备正文图片超时，请重试。' },
  AI_TEMPLATE_IMAGE_UNAVAILABLE: { status: 503, message: '正文中的原图无法读取，请检查图片后重试。' },
};

export function templateSourceErrorStatus(code: string): 400 | 503 | undefined {
  return sourceErrors[code]?.status;
}

export function templateSourceErrorMessage(code: string | null) {
  return code ? sourceErrors[code]?.message : undefined;
}
