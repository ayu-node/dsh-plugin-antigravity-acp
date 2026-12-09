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
    const body = await request.json();
    return { ok: true, body: body && typeof body === 'object' ? body : {} };
  } catch {
    if (optional) return { ok: true, body: {} };
    return { ok: false, error: '请求体必须是有效 JSON。' };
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
