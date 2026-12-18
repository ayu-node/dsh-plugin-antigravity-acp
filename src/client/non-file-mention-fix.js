const UNIX_ROOT_DIRS = new Set([
  "bin", "boot", "dev", "etc", "home", "lib", "lib64", "media",
  "mnt", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var",
]);

const COMMON_PROJECT_DIRS = new Set([
  "src", "lib", "bin", "test", "tests", "dist", "build", "docs", "scripts",
  "config", "configs", "packages", "apps", "plugins", "components", "pages",
  "utils", "hooks", "assets", "public", "static", "vendor", "tools", "cmd",
  "pkg", "internal", "include", "resources", "examples", "node_modules",
]);

const KNOWN_FILE_EXT_RE =
  /\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonc|jsonl|md|mdx|txt|yml|yaml|toml|ini|cfg|conf|env|lock|log|csv|tsv|xml|html|htm|css|scss|less|vue|svelte|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|bat|cmd|exe|dll|so|dylib|app|dmg|msi|pkg|zip|tar|gz|tgz|zstd|7z|rar|png|jpg|jpeg|gif|webp|svg|ico|pdf|doc|docx|xls|xlsx|ppt|pptx|sql|db|sqlite|pb|pbtxt|wasm|map)$/iu;

/**
 * 判断 DSH 渲染为 _fileMention_ 的行内代码是否属于非文件路径（命令、路由、IP/CIDR、指标、配置键、函数表达式等）。
 * 优先放行真实文件路径与可执行程序（如 model.js、agy.exe、lib/quota.js、~/.local/bin/agy、C:\...、/etc/hosts）。
 */
function isNonFileMention(raw) {
  const text = String(raw || "").trim();
  if (!text) return false;
  // 1. 明显函数调用（标识符紧贴括号）、正则字面量或代码语法符号（箭头/可选链/分号/花括号）
  if (
    /[a-zA-Z0-9_$]\([^)]*\)/u.test(text) ||
    /^\/(?:\^|.*\\[dDwWsS.*+?()[\]|]).*\/[gimsuvy]*$/u.test(text) ||
    /=>|->|\?\.|[;{}]|===|!==/u.test(text)
  )
    return true;
  // 2. URL（http://、https://、file:// 等）
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(text)) return true;
  // 3. HTTP 动词 + 路由 / API 路由
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//iu.test(text)) return true;
  if (/^\/api(?:\/|$)/iu.test(text)) return true;
  // 4. 含命令行参数标志或带空格的斜杠对比（如 agy -p /usage、max / p95 / stddev、Find-NetRoute -...）
  if (/\s--?[a-zA-Z]/u.test(text) || /^--?[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/u.test(text)) return true;
  if (/\s\/\s/u.test(text)) return true;
  // 5. 优先放行明确的真实本地文件与可执行程序路径（兼容 Program Files (x86) 与 Next.js [id]/page.tsx）
  if (/^[a-zA-Z]:[\\/]/u.test(text) || /^~[\\/]/u.test(text) || /^\.\.?[\\/]/u.test(text)) return false;
  if (!/\s/u.test(text) && !/[=]/u.test(text) && KNOWN_FILE_EXT_RE.test(text)) return false;
  // 6. 剩余含赋值/方括号的配置片段（如 avg=3.71ms、route-exclude-address: [192.168.31.0/24]）
  if (/[[\]=]/u.test(text)) return true;
  // 6. IP / CIDR / 端口 / IPv6 / MAC / Wi-Fi 标准 / 数值单位 / 序号 / 转义符
  if (/^\d{1,3}(?:\.\d{1,3}){2}\.(?:\d{1,3}|x)(?:\/\d{1,2}|:\d{1,5})?$/iu.test(text)) return true;
  if (/^[0-9a-fA-F:]*::[0-9a-fA-F:]*(?:\/\d{1,3})?$/u.test(text)) return true;
  if (/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}(?:\/[0-9a-fA-F]{2})?$/u.test(text)) return true;
  if (/^802\.11[a-z0-9/]+$/iu.test(text)) return true;
  if (/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(text)) return true;
  if (/^\d+(?:\.\d+)?(?:\s*~\s*\d+(?:\.\d+)?)?\s*(?:ms|s|us|ns|bps|kbps|mbps|gbps|kb|mb|gb|tb|hz|khz|mhz|ghz|dbm|%|px|rem)$/iu.test(text)) return true;
  if (/^\d+\.\s+\S/u.test(text)) return true;
  if (/^\\[tnr0bfv\\'"]$/u.test(text)) return true;
  // 7. 含空格的非路径短语（如 avg 3.71ms、.NET Ping、WPA2/WPA3 混合、Unexpected '...' TSV）
  if (/\s/u.test(text) && !/[\\/].+\.[a-zA-Z0-9]{1,8}$/u.test(text)) return true;
  // 8. 单段斜杠命令（排除真实 Unix 根目录）
  const slashCmd = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})$/u.exec(text);
  if (slashCmd && !UNIX_ROOT_DIRS.has(slashCmd[1].toLowerCase())) return true;
  // 9. 无扩展名的两段斜杠词对（如 group/period、WLAN-AutoConfig/Operational），放行常见代码/系统目录
  const slashPair = /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/u.exec(text);
  if (slashPair) {
    const head = slashPair[1].toLowerCase();
    if (!UNIX_ROOT_DIRS.has(head) && !COMMON_PROJECT_DIRS.has(head)) return true;
  }
  // 10. 无斜杠的点号配置键/槽位名（如 settings.section、conversation.input.dock、tun.route-exclude-address）
  if (!/[\\/]/u.test(text) && /^[a-zA-Z_][a-zA-Z0-9_-]*(?:\.[a-zA-Z_][a-zA-Z0-9_-]*)+$/u.test(text)) {
    const lastSeg = text.slice(text.lastIndexOf(".") + 1);
    if (lastSeg.length >= 4 || lastSeg.includes("-")) return true;
  }
  return false;
}

/**
 * 无侵入修复 DSH 将斜杠命令、API 路由与函数调用表达式误渲染为文件按钮的问题：
 * 保留 DSH 原生蓝色文字，隐藏文件图标、禁用点击打开文件管理器，不删改 React DOM 节点。
 */
function installNonFileMentionFix() {
  if (typeof document === "undefined") return () => {};
  // Never infer ownership from the currently selected model: historical messages may use another provider.
  const isPluginMessage = (el) => {
    const message = el?.closest?.('[data-message-id], [data-antigravity-acp-message]');
    return Boolean(message && (
      message.getAttribute('data-antigravity-acp-message') === 'true' ||
      message.getAttribute('data-provider') === 'antigravity-acp' ||
      message.getAttribute('data-message-provider') === 'antigravity-acp'
    ));
  };
  const STYLE_ID = "dsh-antigravity-nonfile-mention-fix";
  let styleEl = document.getElementById(STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_ID;
    styleEl.textContent = [
      'button[data-dsh-nonfile-code="1"] {',
      "  cursor: text !important;",
      "  user-select: text !important;",
      "  -webkit-user-select: text !important;",
      "}",
      'button[data-dsh-nonfile-code="1"]:hover {',
      "  text-decoration: none !important;",
      "}",
      'button[data-dsh-nonfile-code="1"] > svg {',
      "  display: none !important;",
      "}",
    ].join("\n");
    (document.head || document.documentElement).appendChild(styleEl);
  }

  const patchNode = (el) => {
    if (!el || el.nodeType !== 1) return;
    const text = (el.getAttribute("title") || el.textContent || "").trim();
    const shouldPatch = isPluginMessage(el) && isNonFileMention(text);
    if (el.dataset.dshNonfileText === text && (el.dataset.dshNonfileCode === "1") === shouldPatch) return;
    el.dataset.dshNonfileText = text;
    if (shouldPatch) {
      if (el.dataset.dshNonfileCode !== "1") {
        const originalLabel = el.getAttribute("aria-label");
        el.dataset.dshOrigAriaPresent = originalLabel === null ? "0" : "1";
        el.dataset.dshOrigAriaLabel = originalLabel ?? "";
      }
      el.dataset.dshNonfileCode = "1";
      el.setAttribute("aria-label", text);
    } else if (el.dataset.dshNonfileCode) {
      // 流式输出中途从命令前缀增长为真实路径（如 /us -> /usr/local/bin/agy）时，完整还原原属性
      delete el.dataset.dshNonfileCode;
      if (el.dataset.dshOrigAriaPresent === "1") {
        el.setAttribute("aria-label", el.dataset.dshOrigAriaLabel);
      } else {
        el.removeAttribute("aria-label");
      }
      delete el.dataset.dshOrigAriaPresent;
      delete el.dataset.dshOrigAriaLabel;
    }
  };

  const isFileMentionButton = (el) =>
    Boolean(
      el &&
        el.nodeType === 1 &&
        el.tagName === "BUTTON" &&
        typeof el.className === "string" &&
        el.className.includes("_fileMention_"),
    );

  const scanSubtree = (root) => {
    if (!root || root.nodeType !== 1 || root.isConnected === false) return;
    if (root.tagName === "BUTTON") {
      if (isFileMentionButton(root)) patchNode(root);
      return;
    }
    if (typeof root.getElementsByTagName === "function") {
      const buttons = root.getElementsByTagName("button");
      for (let i = 0; i < buttons.length; i += 1) {
        if (isFileMentionButton(buttons[i])) patchNode(buttons[i]);
      }
    }
  };

  /** 仅增量扫描本次变更涉及的节点，避免流式输出期间每帧全页 querySelectorAll */
  const pendingRoots = new Set();
  let rafId = 0;
  let usedRaf = false;
  const scheduleFlush = () => {
    if (rafId) return;
    if (typeof requestAnimationFrame === "function") {
      usedRaf = true;
      rafId = requestAnimationFrame(flushPending);
    } else {
      usedRaf = false;
      rafId = setTimeout(flushPending, 16);
    }
  };
  const flushPending = () => {
    rafId = 0;
    if (pendingRoots.size === 0) return;
    const roots = Array.from(pendingRoots);
    // 若父子节点同时入队，跳过被已入队祖先包含的子节点，避免重复扫描同一子树
    const deduped =
      roots.length <= 1
        ? roots
        : roots.filter((node) => {
            if (!node || node.isConnected === false) return false;
            let cur = node.parentElement;
            while (cur) {
              if (pendingRoots.has(cur)) return false;
              cur = cur.parentElement;
            }
            return true;
          });
    pendingRoots.clear();
    for (let i = 0; i < deduped.length; i += 1) {
      scanSubtree(deduped[i]);
    }
  };

  const onInterceptClick = (e) => {
    const target = e.target && typeof e.target.closest === "function"
      ? e.target.closest('button[data-dsh-nonfile-code="1"]')
      : null;
    if (!target || !isPluginMessage(target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
  };

  document.addEventListener("click", onInterceptClick, true);

  let observer = null;
  const observeRoot = document.body || document.documentElement;
  if (typeof MutationObserver === "function" && observeRoot) {
    observer = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i];
        if (rec.type === "characterData") {
          // O(1) 标签短路：_fileMention_ 文本最多嵌套 1 层于 BUTTON 内，99.9% 流式正文直接跳过
          const p1 = rec.target && rec.target.parentElement;
          if (isFileMentionButton(p1)) {
            pendingRoots.add(p1);
          } else {
            const p2 = p1 && p1.parentElement;
            if (isFileMentionButton(p2)) pendingRoots.add(p2);
          }
        } else if (rec.type === "childList" && rec.addedNodes) {
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            const node = rec.addedNodes[j];
            if (node && node.nodeType === 1) pendingRoots.add(node);
          }
        }
      }
      if (pendingRoots.size > 0) scheduleFlush();
    });
    observer.observe(observeRoot, { childList: true, subtree: true, characterData: true });
  }
  if (observeRoot) scanSubtree(observeRoot);

  return () => {
    if (observer) observer.disconnect();
    pendingRoots.clear();
    if (rafId) {
      if (usedRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      else clearTimeout(rafId);
      rafId = 0;
    }
    document.removeEventListener("click", onInterceptClick, true);
    if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
  };
}

exports.isNonFileMention = isNonFileMention;
exports.installNonFileMentionFix = installNonFileMentionFix;
