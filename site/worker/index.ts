interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS: Fetcher;
  RELEASES_WORKER: Fetcher;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname === "/releases" ||
      url.pathname.startsWith("/releases/") ||
      url.pathname === "/registry" ||
      url.pathname.startsWith("/registry/")
    ) {
      return env.RELEASES_WORKER.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
