window.__ModuleLoader__.load({
  id: "weir-harness",
  chunk: "client.masking-model.js",
  factory: () => {
    // DERIVED FROM src/context-guard/observation-masking.js; parity-tested with
    // host-formatted pointers. Only the fallback needs to parse pointer text.
    const MASK_PREFIX = "[Weir masked observation] ";
    // Kept in sync with src/context-guard/tracker-key.js by the masking view tests.
    const CONTEXT_TRACKER_PROJECTION_KEY = "weirContextTrackerV3";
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

    /** @param {({ kind: "masking", key: string } | { kind: "barrier" | "ignored" })[]} entries */
    function partitionMaskingRuns(entries) {
      const runs = new Map();
      let run = [];
      for (const entry of entries) {
        if (entry.kind === "barrier") run = [];
        if (entry.kind === "masking") {
          run.push(entry.key);
          runs.set(entry.key, run);
        }
      }
      return runs;
    }

    function fallbackItem({ seq, text, callId }) {
      const parsed = parseObservationPointer(text);
      if (!parsed) return null;
      const pointerCharCount = Array.from(text).length;
      const shadowedTokens = Math.ceil(parsed.originalCharCount / 4);
      const reclaimedTokens = Math.max(0, shadowedTokens - Math.ceil(pointerCharCount / 4));
      return { ...parsed, seq, callId, pruneSeq: null, pointerCharCount, shadowedTokens, reclaimedTokens, supersededByEdit: false };
    }

    function resolveMaskingNode(projection, nodeData, runNodes = nodeData ? [nodeData] : []) {
      if (!isSeq(nodeData?.seq)) return { kind: "hidden" };
      const projectedBySeq = new Map();
      const runSeqs = new Set(runNodes.map(entry => entry?.seq));
      for (const batch of projection?.batches ?? []) {
        for (const item of batch.items) {
          if (runSeqs.has(item.seq)) projectedBySeq.set(item.seq, batch);
        }
      }
      const firstMemberById = new Map();
      const seen = new Set();
      const batches = [];
      let leaderSeq, lastFallback;
      for (const entry of runNodes) {
        const seq = entry?.seq;
        if (!isSeq(seq)) {
          lastFallback = undefined;
          continue;
        }
        const projected = projectedBySeq.get(seq);
        if (projected) {
          lastFallback = undefined;
          if (seen.has(projected.id)) continue;
          if (!firstMemberById.has(projected.id)) firstMemberById.set(projected.id, seq);
          // A paged run can stand in for a missing head, but isolated
          // followers must stay hidden before the flow has attached.
          if (seq !== projected.firstItemSeq && (runNodes.length === 1 || runSeqs.has(projected.firstItemSeq))) continue;
          seen.add(projected.id);
          leaderSeq ??= firstMemberById.get(projected.id);
          batches.push(projected);
          continue;
        }
        const item = fallbackItem(entry);
        if (!item) {
          lastFallback = undefined;
          continue;
        }
        // An atomic pass alternates prune and replacement events.
        if (!lastFallback || seq <= lastFallback.endSeq || seq - lastFallback.endSeq > 2) {
          lastFallback = {
            id: String(seq), startSeq: seq, firstItemSeq: seq, endSeq: seq, time: Number.isFinite(entry.time) ? entry.time : null,
            absoluteStep: null, totalShadowedTokens: 0, totalReclaimedTokens: 0, totalOriginalChars: 0, items: [],
          };
          leaderSeq ??= seq;
          batches.push(lastFallback);
        }
        lastFallback.items.push(item);
        lastFallback.endSeq = seq;
        lastFallback.totalShadowedTokens += item.shadowedTokens;
        lastFallback.totalReclaimedTokens += item.reclaimedTokens;
        lastFallback.totalOriginalChars += item.originalCharCount;
      }
      if (nodeData.seq !== leaderSeq) return { kind: "hidden" };
      const rereadSet = new Set(projection?.rereadSeqs ?? []);
      if (batches.length === 1) return { kind: "batch", batch: batches[0], rereadSet };
      return batches.reduce((group, batch) => {
        group.totalMaskedCount += batch.items.length;
        group.totalShadowedTokens += batch.totalShadowedTokens;
        group.totalReclaimedTokens += batch.totalReclaimedTokens;
        group.totalOriginalChars += batch.totalOriginalChars;
        return group;
      }, { kind: "group", batches, rereadSet, totalMaskedCount: 0,
        totalShadowedTokens: 0, totalReclaimedTokens: 0, totalOriginalChars: 0 });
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
      passesMany: "{count} passes",
      passLabel: "Pass {index}",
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
      passesMany: "{count} 次遮蔽",
      passLabel: "第 {index} 次",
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
      formatTokenCount, formatCharCount, displayPath, partitionMaskingRuns, resolveMaskingNode, resolveRereadToolModel,
      dictionaries: { en, zh },
    };
  },
});
