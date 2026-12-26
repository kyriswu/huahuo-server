-- API already reads id and provider. Retry eligibility also needs confirmed ACS release.
GRANT SELECT (state) ON public.funasr_allocations TO huahuo_api;
