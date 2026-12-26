if (process.env.SERVICE_ROLE === 'worker' && process.env.WORKER_DOWNLOAD_HTTPS_PROXY &&
    (process.env.WORKER_DOWNLOAD_HTTPS_PROXY !== 'http://download-proxy.net-ops:3128' ||
     process.env.HTTPS_PROXY !== 'http://egress-proxy.net-ops:3128')) {
  throw new Error('WORKER_DOWNLOAD_PROXY_INVALID');
}
