// Synthetic Work Relay #135 contract fixture: redirect the bare mount only.
// Binding dispatch receives the original Request without a path/header rewrite.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/supervisor') {
      url.pathname += '/';
      return Response.redirect(url.href, 308);
    }
    return env.SUPERVISOR.fetch(request);
  },
};
