export const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });

export async function readJsonBody(request, { optional = false } = {}) {
  try {
    let body;
    if (typeof request?.text === 'function') {
      const raw = await request.text();
      if (!raw.trim()) {
        return optional
          ? { ok: true, body: {} }
          : { ok: false, error: 'Invalid JSON request body.' };
      }
      body = JSON.parse(raw);
    } else if (typeof request?.json === 'function') {
      body = await request.json();
    } else {
      return optional
        ? { ok: true, body: {} }
        : { ok: false, error: 'Invalid JSON request body.' };
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { ok: false, error: 'Invalid JSON request body.' };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, error: 'Invalid JSON request body.' };
  }
}

/**
 * 声明式 HTTP 路由注册器：统一包装 ctx.effect 与未捕获异常。
 * @param {any} ctx
 * @param {any} fetchReg
 */
export function createRouteRegistrar(ctx, fetchReg) {
  return {
    register({ path, methods, label, handler }) {
      ctx.effect(
        () =>
          fetchReg.register({
            path,
            methods,
            requestBody: 'buffered',
            fetch: async (request) => {
              try {
                return await handler(request);
              } catch (error) {
                return json({ ok: false, error: error?.message || String(error) }, 500);
              }
            },
          }),
        label || `antigravity-acp: http ${path}`,
      );
    },
  };
}
