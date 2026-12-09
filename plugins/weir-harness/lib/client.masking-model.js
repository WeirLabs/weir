window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.masking-model.js",
  factory: () => {
    // DERIVED FROM src/context-guard/observation-masking.js; parity-tested with
    // host-formatted pointers. Only the fallback needs to parse pointer text.
    const MASK_PREFIX = "[Weir masked observation] ";
    const CONTEXT_TRACKER_PROJECTION_KEY = "weirContextTracker";
    const isSeq = value => Number.isSafeInteger(value) && value >= 0;
    const isPath = value => typeof value === "string" && value.length > 0 && !value.includes("\0");
    const isObservationPointerContent = content => Array.isArray(content) && content.length === 1 &&
      content[0]?.type === "text" && typeof content[0].text === "string" && content[0].text.startsWith(MASK_PREFIX);

    function parseObservationPointer(text) {
      if (typeof text !== "string" || !text.startsWith(MASK_PREFIX)) return null;
      const match = /^([\w-]+)(?: at ("(?:[^"\\]|\\.)*"))?: (\d+) characters, \d+ steps ago\. Read the recorded output with reread_observation\(\{"seq":(\d+)\}\)\.$/u.exec(text.slice(MASK_PREFIX.length));
      if (!match) return null;
      const [, toolName, path, chars, seq] = match;
      const originalSeq = Number(seq), originalCharCount = Number(chars);
      if (!isSeq(originalSeq) || !isSeq(originalCharCount)) return null;
      try {
        const targetPath = path ? JSON.parse(path) : null;
        return { toolName, targetPath: isPath(targetPath) ? targetPath : null, originalCharCount, originalSeq };
      } catch { return null; }
    }

    function formatTokenCount(tokens) {
      if (!Number.isFinite(tokens) || tokens < 0) return "—";
      if (tokens < 1000) return String(Math.round(tokens));
      const million = tokens >= 1_000_000;
      return `${Number((tokens / (million ? 1_000_000 : 1000)).toFixed(1))}${million ? "m" : "k"}`;
    }
    const charFormatter = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
    const formatCharCount = chars => isSeq(chars) ? charFormatter.format(chars) : "—";

    function displayPath(path, cwd) {
      if (!isPath(path)) return "";
      const windows = /^[a-z]:[\\/]|^\\\\/i.test(path);
      const normalize = value => (windows ? value.replace(/\\/g, "/") : value).replace(/\/+$/, "");
      const full = normalize(path);
      const base = isPath(cwd) ? normalize(cwd) : null;
      const comparable = value => windows ? value.toLowerCase() : value;
      let label = path;
      if (base !== null) {
        if (comparable(full) === comparable(base)) label = ".";
        else if (comparable(full).startsWith(comparable(base) + "/")) label = full.slice(base.length + 1);
      }
      const chars = Array.from(label);
      return chars.length > 120 ? `…${chars.slice(-119).join("")}` : label;
    }

    function resolveBatchForNode(projection, nodeData) {
      const { seq, time, text, callId } = nodeData ?? {};
      if (!isSeq(seq)) return { kind: "hidden" };
      const batch = projection?.batches?.find(batch => batch.items.some(item => item.seq === seq));
      if (batch && seq !== batch.firstItemSeq) return { kind: "hidden" };
      const rereadSet = new Set(projection?.rereadSeqs ?? []);
      if (batch) return { kind: "batch", batch, rereadSet };
      const parsed = parseObservationPointer(text);
      if (!parsed) return { kind: "hidden" };
      const pointerCharCount = Array.from(text).length;
      const shadowedTokens = Math.ceil(parsed.originalCharCount / 4);
      const reclaimedTokens = Math.max(0, shadowedTokens - Math.ceil(pointerCharCount / 4));
      return { kind: "batch", rereadSet, batch: {
        id: String(seq), startSeq: seq, firstItemSeq: seq, endSeq: seq, time: Number.isFinite(time) ? time : null,
        absoluteStep: null, totalShadowedTokens: shadowedTokens, totalReclaimedTokens: reclaimedTokens,
        totalOriginalChars: parsed.originalCharCount,
        items: [{ ...parsed, seq, callId, pruneSeq: null, pointerCharCount, shadowedTokens, reclaimedTokens, supersededByEdit: false }],
      } };
    }

    function resolveRereadToolModel(projection, { phase, block } = {}) {
      const pending = phase !== "result";
      const argsRaw = pending ? block?.argsRaw : block?.call?.argsRaw;
      let target;
      if (typeof argsRaw === "string") {
        try { target = JSON.parse(argsRaw)?.seq; } catch { /* May still be streaming. */ }
      } else if (pending) {
        target = block?.args?.get?.("seq");
      }
      const seq = isSeq(target) ? target : null;
      let item = null;
      if (seq !== null) for (const batch of projection?.batches ?? []) {
        item = batch.items.find(candidate => candidate.originalSeq === seq) ?? null;
        if (item) break;
      }
      const error = !pending && Boolean(block?.isError || block?.error);
      const parts = pending ? [] : (block?.content ?? []).filter(part => part?.type === "text" && typeof part.text === "string");
      const text = parts.length ? parts.map(part => part.text).join("\n") : (error ? block?.error?.reason ?? null : null);
      const restoredCharCount = pending || error ? null : parts.reduce((sum, part) => sum + Array.from(part.text).length, 0);
      return { seq, item, restoredCharCount, text, error, pending };
    }

    const en = {
      title: "Observation masking",
      maskedOne: "1 output masked",
      maskedMany: "{count} outputs masked",
      reclaimed: "~{tokens} tokens reclaimed",
      originalChars: "{count} original chars",
      restoredChars: "{count} chars restored",
      superseded: "Superseded by edit",
      reread: "Reread",
      rereadTitle: "Reread observation",
      rereadPending: "Reading…",
      rereadError: "Readback failed",
    };
    const zh = {
      title: "工具输出遮蔽",
      maskedOne: "已遮蔽 1 项输出",
      maskedMany: "已遮蔽 {count} 项输出",
      reclaimed: "估算回收 {tokens} token",
      originalChars: "原文 {count} 字符",
      restoredChars: "已恢复 {count} 字符",
      superseded: "已被编辑取代",
      reread: "已回读",
      rereadTitle: "回读工具输出",
      rereadPending: "正在回读…",
      rereadError: "回读失败",
    };
    return {
      MASK_PREFIX, CONTEXT_TRACKER_PROJECTION_KEY, isObservationPointerContent, parseObservationPointer,
      formatTokenCount, formatCharCount, displayPath, resolveBatchForNode, resolveRereadToolModel,
      dictionaries: { en, zh },
    };
  },
});
