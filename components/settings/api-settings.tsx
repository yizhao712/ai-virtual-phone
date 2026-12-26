"use client";

import { useState, useEffect, useCallback, useContext } from "react";
import { Plus, RefreshCw, Rss, AlertCircle, FileEdit, Trash2, X, Check, Copy, GripVertical, ChevronDown } from "lucide-react";
import { loadApiGroups, saveApiGroups, API_GROUPS_UPDATED_EVENT, type ApiGroup } from "@/lib/api-groups";
import { SettingsContext } from "../phone-settings-app";
import type { ApiConfig } from "@/lib/settings-types";
import { loadApiConfigs, removeApiConfigReferences, saveApiConfigs } from "@/lib/settings-storage";
import { generateEmbedding, isEmbeddingModelName } from "@/lib/memory-embedding";
import { ConfirmDialog } from "@/components/ui/modal";
import { Toggle, Input } from "@/components/ui/form";
import { Alert } from "@/components/ui/feedback";
import { determineBaseUrl, simpleLLMCall } from "@/lib/api-helpers";

const DEFAULT_CONFIGS: ApiConfig[] = [
    {
        id: "default-openai",
        name: "OpenAI 官方",
        provider: "OpenAI",
        apiKey: "",
        defaultModel: "gpt-4o",
        enableNativeTools: true,
        enableImageRecognition: true,
        enableImageGeneration: true,
        preventEmptyGenerateRambling: true,
    }
];

function getNativeToolProtocolLabel(config: ApiConfig): string {
    if (config.provider === "Anthropic" && !config.baseUrl) return "Anthropic";
    if (config.provider === "Google") return "Gemini";
    return "OpenAI-compatible";
}

export function ApiSettings() {
    const { setSubpageRightAction } = useContext(SettingsContext);
    const [configs, setConfigs] = useState<ApiConfig[]>([]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isNewConfig, setIsNewConfig] = useState(false);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    // 拖动排序：按住右侧把手上下拖，松手按位移换算目标位置
    // zone = 该卡片所在的可见区（分组 id 或 ungrouped），fromIndex = 区内的初始索引。
    // 不能直接用 configs 索引：列表是分组优先渲染的，两者并不一致。
    const [drag, setDrag] = useState<{ id: string; startY: number; offset: number; rowH: number; zone: string; fromIndex: number } | null>(null);
    const [isLoaded, setIsLoaded] = useState(false);
    const [movingApiId, setMovingApiId] = useState<string | null>(null);
    const [showGroupPicker, setShowGroupPicker] = useState(false);

    // ── API 分组 ──
    const [groups, setGroups] = useState<ApiGroup[]>([]);
    const [selectMode, setSelectMode] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [nameDialog, setNameDialog] = useState<null | { mode: "create" } | { mode: "rename"; id: string }>(null);
    const [nameDraft, setNameDraft] = useState("");
    const persistGroups = (next: ApiGroup[]) => {
        const cleaned = next.filter(g => g.apiIds.length > 0);
        setGroups(cleaned);
        saveApiGroups(cleaned);
    };
    useEffect(() => {
        const sync = () => setGroups(loadApiGroups());
        window.addEventListener(API_GROUPS_UPDATED_EVENT, sync);
        return () => window.removeEventListener(API_GROUPS_UPDATED_EVENT, sync);
    }, []);
    const toggleSelect = (id: string) => setSelectedIds(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const exitSelectMode = () => { setSelectMode(false); setSelectedIds(new Set()); };
    const createGroup = (name: string) => {
        const ids = configs.filter(c => selectedIds.has(c.id)).map(c => c.id);
        if (ids.length === 0) return;
        const stripped = groups.map(g => ({ ...g, apiIds: g.apiIds.filter(id => !selectedIds.has(id)) }));
        persistGroups([...stripped, { id: `apigrp-${Date.now()}`, name: name.trim() || "新分组", apiIds: ids, collapsed: false }]);
        exitSelectMode();
    };
    const removeSelectedFromGroups = () => {
        persistGroups(groups.map(g => ({ ...g, apiIds: g.apiIds.filter(id => !selectedIds.has(id)) })));
        exitSelectMode();
    };
    
    // 移动单个 API 到指定分组或移出分组
    const moveApiToGroup = (apiId: string, groupId: string | null) => {
        // 先从所有分组中移除该 API
        const stripped = groups.map(g => ({ ...g, apiIds: g.apiIds.filter(id => id !== apiId) }));
        if (groupId === null) {
            // 移出分组（变为未分组）
            persistGroups(stripped.filter(g => g.apiIds.length > 0));
        } else {
            // 添加到目标分组
            const updated = stripped.map(g => 
                g.id === groupId ? { ...g, apiIds: [...g.apiIds, apiId], collapsed: false } : g
            );
            persistGroups(updated.filter(g => g.apiIds.length > 0));
        }
        setMovingApiId(null);
        setShowGroupPicker(false);
    };
    const toggleGroupCollapsed = (gid: string) => persistGroups(groups.map(g => g.id === gid ? { ...g, collapsed: !g.collapsed } : g));

    // Testing and Fetching states
    const [isFetching, setIsFetching] = useState<Record<string, boolean>>({});
    const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({});
    const [isTesting, setIsTesting] = useState<Record<string, boolean>>({});
    const [testResult, setTestResult] = useState<Record<string, { success: boolean; message: string }>>({});

    // Load from localStorage on mount
    useEffect(() => {
        const loaded = loadApiConfigs();
        if (loaded.length > 0) {
            setConfigs(loaded);
        } else {
            setConfigs(DEFAULT_CONFIGS);
            saveApiConfigs(DEFAULT_CONFIGS);
        }
        setIsLoaded(true);
        setGroups(loadApiGroups());
    }, []);

    const persist = useCallback((newConfigs: ApiConfig[]) => {
        setConfigs(newConfigs);
        saveApiConfigs(newConfigs);
    }, []);

    const addConfig = useCallback(() => {
        const newConfig: ApiConfig = {
            id: `config-${Date.now()}`,
            name: "新配置",
            provider: "Custom",
            apiKey: "",
            defaultModel: "",
            enableNativeTools: true,
            enableImageRecognition: false,
            enableImageGeneration: false,
            preventEmptyGenerateRambling: true,
        };
        persist([...configs, newConfig]);
        setIsNewConfig(true);
        setEditingId(newConfig.id);
    }, [configs, persist]);

    useEffect(() => {
        setSubpageRightAction("api",
            <button
                onClick={addConfig}
                className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-[20px] bg-black px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-gray-800 hover:shadow-md active:scale-95 focus:outline-none"
            >
                <Plus size={15} strokeWidth={1.8} />
                <span>新增API方案</span>
            </button>
        );
        return () => setSubpageRightAction("api", null);
    }, [addConfig, setSubpageRightAction]);

    const updateConfig = (id: string, updates: Partial<ApiConfig>) => {
        persist(configs.map(c => c.id === id ? { ...c, ...updates } : c));
    };

    const removeConfig = (id: string) => {
        persist(configs.filter(c => c.id !== id));
        removeApiConfigReferences(id);
        persistGroups(groups.map(g => ({ ...g, apiIds: g.apiIds.filter(x => x !== id) })));
        const newFetchedModels = { ...fetchedModels };
        delete newFetchedModels[id];
        setFetchedModels(newFetchedModels);

        const newTestResults = { ...testResult };
        delete newTestResults[id];
        setTestResult(newTestResults);
    };

    // ── 可见顺序 ──
    // 列表是「分组优先」渲染的（各组在前、未分组在后），configs 数组顺序只是存储顺序，
    // 两者并不一致。排序与复制都必须按可见顺序走，否则会出现：
    //  · 复制分组内的 API，副本进不了组、被甩到「未分组」区末尾；
    //  · 拖动时位移换算出的索引和看到的邻居对不上，未分组区只剩一张卡片时怎么拖都回原位。
    const zoneKeyOf = (id: string): string => {
        const owner = groups.find(g => g.apiIds.includes(id));
        return owner ? `group:${owner.id}` : "ungrouped";
    };
    const zoneIdsOf = (zoneKey: string): string[] => {
        const alive = new Set(configs.map(c => c.id));
        if (zoneKey === "ungrouped") {
            const grouped = new Set(groups.flatMap(g => g.apiIds));
            return configs.filter(c => !grouped.has(c.id)).map(c => c.id);
        }
        const owner = groups.find(g => zoneKey === `group:${g.id}`);
        return owner ? owner.apiIds.filter(id => alive.has(id)) : [];
    };
    const reorderInZone = (zoneKey: string, fromIndex: number, toIndex: number) => {
        const ids = zoneIdsOf(zoneKey);
        if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0
            || fromIndex >= ids.length || toIndex >= ids.length) return;
        const nextIds = [...ids];
        const [moved] = nextIds.splice(fromIndex, 1);
        nextIds.splice(toIndex, 0, moved);
        if (zoneKey === "ungrouped") {
            // 未分组区换位：只回填这些项原本占用的槽位，已分组项的位置不受影响。
            const grouped = new Set(groups.flatMap(g => g.apiIds));
            const slots: number[] = [];
            configs.forEach((c, i) => { if (!grouped.has(c.id)) slots.push(i); });
            const byId = new Map(configs.map(c => [c.id, c]));
            const next = [...configs];
            slots.forEach((slot, i) => {
                const item = byId.get(nextIds[i]);
                if (item) next[slot] = item;
            });
            persist(next);
            return;
        }
        const gid = zoneKey.slice("group:".length);
        persistGroups(groups.map(g => g.id === gid ? { ...g, apiIds: nextIds } : g));
    };

    // 复制：生成「原名 副本」，紧跟原配置显示（Key / 地址 / 模型一并复制）
    const duplicateConfig = (id: string) => {
        const source = configs.find(c => c.id === id);
        if (!source) return;
        const copy: ApiConfig = {
            ...source,
            id: `config-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${source.name || source.defaultModel || source.provider} 副本`,
        };
        const index = configs.findIndex(c => c.id === id);
        if (index < 0) return;
        const next = [...configs];
        next.splice(index + 1, 0, copy);
        persist(next);
        // 原配置在分组里时，副本也要进同一个分组并紧跟其后；
        // 否则它会因为「不属于任何分组」被渲染到未分组区末尾，看起来像跑到了别的位置。
        const owner = groups.find(g => g.apiIds.includes(id));
        if (!owner) return;
        const at = owner.apiIds.indexOf(id);
        persistGroups(groups.map(g => g.id === owner.id
            ? {
                ...g,
                // 折叠状态下复制会让人以为「没复制出来」，顺手展开
                collapsed: false,
                apiIds: [...g.apiIds.slice(0, at + 1), copy.id, ...g.apiIds.slice(at + 1)],
            }
            : g));
    };

    // Use unified determineBaseUrl from api-helpers

    const fetchModels = async (config: ApiConfig) => {
        setIsFetching(prev => ({ ...prev, [config.id]: true }));
        setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "" } }));

        try {
            const baseUrl = determineBaseUrl(config);
            if (!baseUrl) throw new Error("缺少 Base URL");
            if (!config.apiKey) throw new Error("缺少 API Key");

            // Gemini 原生协议（/v1beta）：URL 用 ?key= 鉴权，响应是 { models: [{ name }] }
            // OpenAI 兼容（/v1）：Authorization: Bearer + 响应是 { data: [{ id }] }
            const isGoogleNative = config.provider === "Google";
            // 用户常把完整端点填进 Base URL（如 .../v1/embeddings、.../v1/chat/completions），
            // 拼 /models 前剥掉这类端点后缀；已以 /models 结尾则原样使用。
            const modelsBase = baseUrl
                .replace(/\/$/, "")
                .replace(/\/(chat\/completions|completions|embeddings|messages)$/i, "");
            const modelsUrl = /\/models$/i.test(modelsBase) ? modelsBase : `${modelsBase}/models`;
            const url = isGoogleNative
                ? `${modelsUrl}?key=${encodeURIComponent(config.apiKey)}`
                : modelsUrl;
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (!isGoogleNative) headers["Authorization"] = `Bearer ${config.apiKey}`;

            const response = await fetch(url, { method: "GET", headers });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(errorData.error?.message || `HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            let modelNames: string[] = [];
            if (isGoogleNative && Array.isArray(data?.models)) {
                // Gemini 原生：name 可能是 "models/gemini-2.5-pro" 或纯名字
                modelNames = data.models.map((m: { name: string }) => (m.name || "").replace(/^models\//, ""));
            } else if (Array.isArray(data?.data)) {
                modelNames = data.data.map((m: { id: string }) => m.id);
            } else {
                throw new Error("返回数据格式不符合预期");
            }
            setFetchedModels(prev => ({ ...prev, [config.id]: modelNames }));
            setTestResult(prev => ({ ...prev, [config.id]: { success: true, message: `成功获取 ${modelNames.length} 个模型` } }));
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: `拉取失败: ${msg}` } }));
            setFetchedModels(prev => ({ ...prev, [config.id]: [] }));
        } finally {
            setIsFetching(prev => ({ ...prev, [config.id]: false }));
        }
    };

    const testConnection = async (config: ApiConfig) => {
        if (!config.defaultModel) {
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "请先输入或选择默认模型" } }));
            return;
        }

        setIsTesting(prev => ({ ...prev, [config.id]: true }));
        setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "" } }));

        try {
            // 向量模型配置：测 /embeddings 端点。原来一律测 /chat/completions，
            // 导致 embedding 配置永远 404「测试失败」。
            if (isEmbeddingModelName(config.defaultModel)) {
                const embedding = await generateEmbedding("你好", config, { throwOnError: true });
                if (!embedding) throw new Error("接口未返回向量数据");
                setTestResult(prev => ({
                    ...prev,
                    [config.id]: { success: true, message: `测试成功! 向量模型可用，维度 ${embedding.length}` },
                }));
                return;
            }
            const result = await simpleLLMCall(
                config,
                [{ role: "user", content: "你好" }],
                // Cap (not spend): reasoning models (deepseek-reasoner / gemini-pro 等) burn
                // tokens on hidden reasoning first, so a tiny cap leaves the visible
                // content empty and the test falsely fails (finishReason=length).
                // 4096 covers heavy thinkers; a "你好" reply still stops well before it.
                { temperature: 0.2, max_tokens: 4096 },
            );
            if (result.error || !result.content) {
                throw new Error(result.error || "模型返回了空内容");
            }
            const reply = result.content.replace(/\s+/g, " ").trim();
            const preview = reply.length > 80 ? `${reply.slice(0, 80)}...` : reply;
            setTestResult(prev => ({
                ...prev,
                [config.id]: { success: true, message: `测试成功! 模型回复: ${preview}` },
            }));
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: `测试失败: ${msg}` } }));
        } finally {
            setIsTesting(prev => ({ ...prev, [config.id]: false }));
        }
    };

    // 渲染顺序：先各分组（折叠则只显示标题），再未分组的 API
    type ApiRenderItem = { type: "group"; group: ApiGroup; count: number } | { type: "api"; config: ApiConfig };
    const renderItems: ApiRenderItem[] = [];
    const groupedIds = new Set(groups.flatMap(g => g.apiIds));
    for (const g of groups) {
        const members = g.apiIds.map(id => configs.find(c => c.id === id)).filter((c): c is ApiConfig => !!c);
        if (members.length === 0) continue;
        renderItems.push({ type: "group", group: g, count: members.length });
        if (!g.collapsed) members.forEach(c => renderItems.push({ type: "api", config: c }));
    }
    configs.filter(c => !groupedIds.has(c.id)).forEach(c => renderItems.push({ type: "api", config: c }));

    if (!isLoaded) return null;

    return (
        <div className="flex flex-col gap-6">
            <div className="flex items-center">
                <h2 className="m-0 mx-2 ts-28 font-bold italic leading-none text-black">API Settings</h2>
                {configs.length > 1 && (
                    <button
                        type="button"
                        className="ml-auto inline-flex h-8 items-center rounded-full border border-black/10 bg-white px-3 text-xs font-bold text-gray-800 shadow-sm active:scale-95"
                        onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    >
                        {selectMode ? "完成" : "多选分组"}
                    </button>
                )}
            </div>

            {configs.length === 0 ? (
                <div className="ui-empty">
                    <div className="ui-icon-circle">
                        <AlertCircle size={24} />
                    </div>
                    <span className="menu-label font-semibold">没有 API 配置</span>
                    <span className="menu-desc max-w-[240px]">
                        配置 API 密钥和模型以连接到 AI 服务。
                    </span>
                    <button onClick={addConfig} className="ui-btn ui-btn-primary rounded-[20px] mt-2">
                        <Plus size={16} /> 添加配置
                    </button>
                </div>
            ) : (
                <div className="flex flex-col gap-2">
                    {renderItems.map(item => item.type === "group" ? (() => {
                        const g = (item as { type: "group"; group: ApiGroup; count: number }).group;
                        const count = (item as { type: "group"; group: ApiGroup; count: number }).count;
                        return (
                            <div
                                key={`grp-${g.id}`}
                                className="flex items-center gap-2 px-2 py-1 cursor-pointer select-none"
                                onClick={() => toggleGroupCollapsed(g.id)}
                            >
                                <ChevronDown size={16} style={{ transform: g.collapsed ? "rotate(-90deg)" : "none", transition: "transform 0.15s" }} />
                                <span className="menu-label font-semibold flex-1 truncate">{g.name}</span>
                                <span className="menu-desc !mt-0">{count}</span>
                                <button type="button" className="ui-link-btn" onClick={(e) => { e.stopPropagation(); setNameDraft(g.name); setNameDialog({ mode: "rename", id: g.id }); }}>重命名</button>
                                <button type="button" className="ui-link-btn" onClick={(e) => { e.stopPropagation(); persistGroups(groups.filter(x => x.id !== g.id)); }}>解散</button>
                            </div>
                        );
                    })() : (() => { const config = (item as { type: "api"; config: ApiConfig }).config; return (
                        <div
                            key={config.id}
                            className="ui-config-card min-w-0 cursor-pointer"
                            data-api-card=""
                            style={{
                                gridColumn: "1 / -1",
                                width: "100%",
                                display: "flex",
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                minHeight: 54,
                                padding: "8px 8px 8px 14px",
                                ...(drag?.id === config.id ? {
                                    transform: `translateY(${drag.offset}px)`,
                                    position: "relative" as const,
                                    zIndex: 5,
                                    boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
                                    transition: "none",
                                } : { transition: "transform 0.15s" }),
                            }}
                            role="button"
                            tabIndex={0}
                            aria-label={`编辑 ${config.name || config.provider}`}
                            onClick={() => (selectMode ? toggleSelect(config.id) : setEditingId(config.id))}
                            onKeyDown={(event) => {
                                if (event.target !== event.currentTarget) return;
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    setEditingId(config.id);
                                }
                            }}
                        >
                            {selectMode && (
                                <input type="checkbox" checked={selectedIds.has(config.id)} readOnly aria-label="选择" />
                            )}
                            <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                                <span className="truncate text-[calc(14px*var(--app-text-scale,1))] font-bold leading-tight text-[var(--c-text-title)]">{config.name || config.provider}</span>
                                <span className="menu-desc truncate !mt-0">{config.defaultModel || config.provider || "未设置模型"}</span>
                            </div>
                            <div className="flex gap-1.5 shrink-0 items-center justify-end">
                                <button
                                    type="button"
                                    title="复制一份"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        duplicateConfig(config.id);
                                    }}
                                    className="ui-link-btn"
                                >
                                    <Copy size={17} />
                                </button>
                                <button
                                    type="button"
                                    title="移动到分组"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        setMovingApiId(config.id);
                                        setShowGroupPicker(true);
                                    }}
                                    className="ui-link-btn"
                                >
                                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 9h18v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9Z"/><polyline points="9 22 9 12 15 12 15 22"/><path d="M12 2 3 7h18l-9-5Z"/></svg>
                                </button>
                                <button
                                    type="button"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        setEditingId(config.id);
                                    }}
                                    className="ui-link-btn"
                                >
                                    <FileEdit size={18} />
                                </button>
                                <button
                                    type="button"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        setConfirmDeleteId(config.id);
                                    }}
                                    className="ui-link-btn"
                                    data-variant="danger"
                                >
                                    <Trash2 size={17} />
                                </button>
                                <span
                                    role="button"
                                    aria-label="按住拖动排序"
                                    title="按住拖动排序"
                                    className="ui-link-btn"
                                    style={{ touchAction: "none", cursor: "grab", padding: "6px 2px", opacity: 0.6 }}
                                    onClick={(event) => event.stopPropagation()}
                                    onPointerDown={(event) => {
                                        event.stopPropagation();
                                        const card = (event.currentTarget as HTMLElement).closest("[data-api-card]") as HTMLElement | null;
                                        const rect = card?.getBoundingClientRect();
                                        const zone = zoneKeyOf(config.id);
                                        // rowH = 单张卡片高度 + 列表固定间距（容器 gap-2 = 8px）。
                                        // 不要拿相邻卡片反推：所有分组的卡片都在同一个父容器里，
                                        // 相邻元素可能是别的分组、中间还隔着分组标题行，反推出的行高会偏大，
                                        // 拖动一格实际移动不满一格，看起来就像「拖不动」。
                                        const rowH = (rect?.height ?? 54) + 8;
                                        const fromIndex = Math.max(0, zoneIdsOf(zone).indexOf(config.id));
                                        event.currentTarget.setPointerCapture(event.pointerId);
                                        setDrag({ id: config.id, startY: event.clientY, offset: 0, rowH, zone, fromIndex });
                                    }}
                                    onPointerMove={(event) => {
                                        if (!drag || drag.id !== config.id) return;
                                        setDrag({ ...drag, offset: event.clientY - drag.startY });
                                    }}
                                    onPointerUp={() => {
                                        if (!drag || drag.id !== config.id) return;
                                        // 只在拖起时所在的那个区里换位：跨区拖（从一个分组拖到未分组）
                                        // 需要同步改分组归属，属于另一件事，先按同区排序处理。
                                        const zoneCount = zoneIdsOf(drag.zone).length;
                                        const to = Math.max(0, Math.min(zoneCount - 1, drag.fromIndex + Math.round(drag.offset / drag.rowH)));
                                        setDrag(null);
                                        reorderInZone(drag.zone, drag.fromIndex, to);
                                    }}
                                    onPointerCancel={() => setDrag(null)}
                                >
                                    <GripVertical size={18} />
                                </span>
                            </div>
                        </div>
                    ); })())}
                </div>
            )}

            {selectMode && (
                <div className="sticky bottom-2 z-10 flex items-center gap-2 rounded-2xl border border-black/10 bg-white p-2 shadow-md">
                    <span className="menu-desc !mt-0 flex-1">已选 {selectedIds.size} 个</span>
                    <button type="button" className="ui-btn ui-btn-primary" disabled={selectedIds.size === 0} onClick={() => { setNameDraft(""); setNameDialog({ mode: "create" }); }}>建组</button>
                    <button type="button" className="ui-btn ui-btn-outline" disabled={selectedIds.size === 0} onClick={removeSelectedFromGroups}>移出分组</button>
                    <button type="button" className="ui-btn ui-btn-ghost" onClick={exitSelectMode}>取消</button>
                </div>
            )}

            {nameDialog && (
                <div className="modal-overlay" onClick={() => setNameDialog(null)}>
                    <div className="modal-dialog" onClick={e => e.stopPropagation()}>
                        <div className="ts-17 font-semibold text-center text-[var(--c-text)]">{nameDialog.mode === "create" ? "新建分组" : "重命名分组"}</div>
                        <Input type="text" value={nameDraft} onChange={e => setNameDraft(e.target.value)} placeholder="分组名称" />
                        <div className="flex gap-3 w-full">
                            <button className="ui-btn ui-btn-ghost flex-1" onClick={() => setNameDialog(null)}>取消</button>
                            <button
                                className="ui-btn ui-btn-success flex-1"
                                onClick={() => {
                                    const dialog = nameDialog;
                                    setNameDialog(null);
                                    if (dialog.mode === "create") createGroup(nameDraft);
                                    else persistGroups(groups.map(g => g.id === dialog.id ? { ...g, name: nameDraft.trim() || g.name } : g));
                                }}
                            >保存</button>
                        </div>
                    </div>
                </div>
            )}

            {/* 移动到分组弹窗 */}
            {showGroupPicker && movingApiId && (
                <div className="modal-overlay" onClick={() => { setShowGroupPicker(false); setMovingApiId(null); }}>
                    <div className="modal-dialog" onClick={e => e.stopPropagation()}>
                        <div className="ts-17 font-semibold text-center text-[var(--c-text)] mb-4">移动到分组</div>
                        <div className="flex flex-col gap-2 max-h-[300px] overflow-y-auto">
                            {/* 未分组选项 */}
                            <button
                                type="button"
                                onClick={() => moveApiToGroup(movingApiId, null)}
                                className="ui-btn ui-btn-outline text-left"
                            >
                                <span className="flex items-center gap-2">
                                    <span className="w-4 h-4 rounded-full border border-gray-300" />
                                    未分组
                                </span>
                            </button>
                            {/* 现有分组 */}
                            {groups.map(g => (
                                <button
                                    key={g.id}
                                    type="button"
                                    onClick={() => moveApiToGroup(movingApiId, g.id)}
                                    className="ui-btn ui-btn-outline text-left"
                                >
                                    <span className="flex items-center gap-2">
                                        <span className="w-4 h-4 rounded-full border border-gray-300" />
                                        {g.name} ({g.apiIds.length})
                                    </span>
                                </button>
                            ))}
                        </div>
                        <div className="flex gap-3 w-full mt-4">
                            <button className="ui-btn ui-btn-ghost flex-1" onClick={() => { setShowGroupPicker(false); setMovingApiId(null); }}>取消</button>
                        </div>
                    </div>
                </div>
            )}

            {editingId && (
                <div className="modal-overlay modal-overlay-bottom">
                    <div className="modal-sheet" data-ui="modal-sheet">
                        <div className="modal-header" data-ui="modal-header">
                            <button onClick={() => { if (isNewConfig && editingId) removeConfig(editingId); setIsNewConfig(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-muted"><X size={18} /></button>
                            <span className="modal-header-title">{isNewConfig ? "添加配置" : "编辑配置"}</span>
                            <button onClick={() => { setIsNewConfig(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-action"><Check size={18} /></button>
                        </div>

                        <div className="modal-body hide-scrollbar flex flex-col gap-4 pb-10" data-ui="modal-body">
                            {(() => {
                                const config = configs.find(c => c.id === editingId);
                                if (!config) return null;
                                return (
                                    <>
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">配置名称 (Name)</label>
                                            <Input
                                                type="text"
                                                value={config.name || ""}
                                                onChange={(e) => updateConfig(config.id, { name: e.target.value })}
                                                placeholder="例如: 我的 OpenAI"
                                            />
                                        </div>
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">服务商 (Provider)</label>
                                            <select
                                                value={config.provider}
                                                onChange={(e) => updateConfig(config.id, { provider: e.target.value })}
                                                className="ui-select"
                                            >
                                                <option value="OpenAI">OpenAI</option>
                                                <option value="Anthropic">Anthropic</option>
                                                <option value="Google">Google Gemini</option>
                                                <option value="DeepSeek">DeepSeek</option>
                                                <option value="Groq">Groq</option>
                                                <option value="OpenRouter">OpenRouter</option>
                                                <option value="Moonshot">Kimi (Moonshot)</option>
                                                <option value="Zhipu">Zhipu (GLM)</option>
                                                <option value="SiliconFlow">SiliconFlow</option>
                                                <option value="TogetherAI">Together AI</option>
                                                <option value="Custom">自定义 (Custom)</option>
                                            </select>
                                        </div>

                                        {/* Custom 必填 Base URL；其他 provider 可选填中转站地址 */}
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">
                                                Base URL {config.provider === "Custom" ? "（必填）" : "（可选，留空用官方端点）"}
                                                {config.provider === "Google" && (
                                                    <span style={{ color: "#888", marginLeft: 6, fontSize: "0.85em" }}>
                                                        中转站填 https://xxx/v1beta 走原生协议
                                                    </span>
                                                )}
                                            </label>
                                            <Input
                                                type="url"
                                                value={config.baseUrl || ""}
                                                onChange={(e) => updateConfig(config.id, { baseUrl: e.target.value })}
                                                placeholder={
                                                    config.provider === "Custom"
                                                        ? "https://api.example.com/v1"
                                                        : config.provider === "Google"
                                                            ? "https://your-proxy.example.com/v1beta"
                                                            : "默认用官方端点，留空即可"
                                                }
                                            />
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">API Key</label>
                                            <Input
                                                type="password"
                                                value={config.apiKey}
                                                onChange={(e) => updateConfig(config.id, { apiKey: e.target.value })}
                                                placeholder="sk-..."
                                            />
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">默认模型 (Default Model)</label>
                                            <div className="flex gap-2">
                                                <div className="flex-1 min-w-0 flex flex-col gap-1">
                                                    <input
                                                        type="text"
                                                        list={`models-${config.id}`}
                                                        value={config.defaultModel}
                                                        onChange={(e) => updateConfig(config.id, { defaultModel: e.target.value })}
                                                        placeholder="直接输入模型名，或点输入框选择已拉取的模型"
                                                        className="ui-input w-full"
                                                    />
                                                    <datalist id={`models-${config.id}`}>
                                                        {(fetchedModels[config.id] ?? []).map(m => (
                                                            <option key={m} value={m} />
                                                        ))}
                                                    </datalist>
                                                    {/* iOS Safari 不弹 datalist，改用可点选的显式列表：既能下拉选，也能在上面手输 */}
                                                    {(fetchedModels[config.id] ?? []).length > 0 && (
                                                        <div className="flex flex-col gap-1 mt-1">
                                                            <span className="menu-desc ml-1">已拉取 {fetchedModels[config.id].length} 个模型，点击选择</span>
                                                            <div className="flex flex-col gap-0.5 max-h-[220px] overflow-y-auto rounded-xl border border-[var(--c-border)] p-1">
                                                                {fetchedModels[config.id].map(m => (
                                                                    <button
                                                                        key={m}
                                                                        type="button"
                                                                        onClick={() => updateConfig(config.id, { defaultModel: m })}
                                                                        className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left"
                                                                        style={{
                                                                            background: config.defaultModel === m ? "color-mix(in srgb, var(--c-icon-active) 12%, transparent)" : "transparent",
                                                                            color: config.defaultModel === m ? "var(--c-icon-active)" : "var(--c-text-title)",
                                                                            fontSize: "calc(12.6px*var(--app-text-scale,1))",
                                                                        }}
                                                                    >
                                                                        <span className="min-w-0 truncate">{m}</span>
                                                                        {config.defaultModel === m ? <Check size={14} className="shrink-0" /> : null}
                                                                    </button>
                                                                ))}
                                                            </div>
                                                        </div>
                                                    )}
                                                    {config.defaultModel && (
                                                        <span className="menu-desc ml-1 break-all">当前模型：{config.defaultModel}</span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>

                                        <div className="flex gap-3 mt-1">
                                            <button
                                                onClick={() => fetchModels(config)}
                                                disabled={isFetching[config.id]}
                                                className="ui-btn ui-btn ui-btn-soft-action flex-1"
                                            >
                                                <RefreshCw size={16} className={isFetching[config.id] ? "animate-spin" : ""} />
                                                {isFetching[config.id] ? "拉取中..." : "拉取模型列表"}
                                            </button>

                                            <button
                                                onClick={() => testConnection(config)}
                                                disabled={isTesting[config.id]}
                                                className="ui-btn ui-btn ui-btn-success flex-1"
                                            >
                                                <Rss size={16} className={isTesting[config.id] ? "animate-spin" : ""} />
                                                {isTesting[config.id] ? "测试中..." : "测试连接"}
                                            </button>
                                        </div>

                                        {testResult[config.id] && testResult[config.id].message && (
                                            <Alert variant={testResult[config.id].success ? "success" : "danger"}>
                                                <AlertCircle size={16} className="mt-[2px] shrink-0" />
                                                <span className="break-all leading-[1.5]">{testResult[config.id].message}</span>
                                            </Alert>
                                        )}

                                        <div
                                            className="ui-toggle-row mt-2 overflow-visible"
                                            style={{ display: "block", position: "relative", height: "auto", flexShrink: 0, padding: "14px 76px 14px 16px" }}
                                        >
                                            <span className="menu-label font-medium">启用原生工具调用</span>
                                            <span className="menu-desc whitespace-normal break-words leading-[1.45]">
                                                开启后自动选择该服务商可用的原生工具格式（当前：{getNativeToolProtocolLabel(config)}）；关闭后使用文本动作协议。
                                            </span>
                                            <span style={{ position: "absolute", top: 0, bottom: 0, right: 16, display: "flex", alignItems: "center" }}>
                                                <Toggle
                                                    checked={config.enableNativeTools !== false}
                                                    onChange={(v) => updateConfig(config.id, { enableNativeTools: v })}
                                                />
                                            </span>
                                        </div>

                                        <div className="ui-toggle-row mt-2">
                                            <span className="menu-label font-medium">启用图像识别</span>
                                            <Toggle checked={config.enableImageRecognition} onChange={(v) => updateConfig(config.id, { enableImageRecognition: v })} />
                                        </div>

                                        <div className="ui-toggle-row mt-2">
                                            <span className="flex min-w-0 flex-col">
                                                <span className="menu-label font-medium">防胡言乱语</span>
                                                <span className="menu-desc">防止没有用户输入时胡言乱语</span>
                                            </span>
                                            <Toggle
                                                checked={config.preventEmptyGenerateRambling === true}
                                                onChange={(v) => updateConfig(config.id, { preventEmptyGenerateRambling: v })}
                                            />
                                        </div>

                                    </>
                                )
                            })()}
                        </div>
                    </div>
                </div>
            )}

            {confirmDeleteId && (
                <ConfirmDialog
                    title="确认删除？"
                    message="删除配置后无法恢复。是否继续？"
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="确认删除"
                    cancelLabel="取消"
                    onConfirm={() => {
                        removeConfig(confirmDeleteId);
                        setConfirmDeleteId(null);
                    }}
                    onCancel={() => setConfirmDeleteId(null)}
                />
            )}
        </div>
    );
}
