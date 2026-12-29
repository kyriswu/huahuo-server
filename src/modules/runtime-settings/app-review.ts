export const reviewPlatforms = ['ios', 'android'] as const;
export type ReviewPlatform = typeof reviewPlatforms[number];
export const reviewKey = (platform: ReviewPlatform) => 'appReview.' + platform;

// Use the installation package version verbatim, without build metadata.
export const packageVersionPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$';
const packageVersion = new RegExp(packageVersionPattern);

export function isReviewVersionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(version =>
    typeof version === 'string' && packageVersion.test(version)) && new Set(value).size === value.length;
}
