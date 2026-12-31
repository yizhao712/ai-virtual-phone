"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { ChatSession, ChatMessage, loadChatMessages, pushChatMessage, getLatestCharacterStateValues } from "@/lib/chat-storage";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "@/lib/chat-status-region";
import type { StateValue } from "@/lib/chat-storage";
import { parseStateValues, mergeStateValues } from "@/lib/state-value-parser";
import { parseAIResponse } from "@/lib/rich-message-parser";
import { generateChatCompletion, flattenCompletionResult, ChatEngineError } from "@/lib/chat-engine";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { cancelFollowUp } from "@/lib/follow-up-service";
import { createSTTSession, type STTSession } from "@/lib/stt-service";
import { resolveVoiceConfig, playAudioBlob, playAudioBlobViaMediaElement, setCallAudioSessionActive } from "@/lib/tts-service";
import { playSpeechStream } from "@/lib/tts-stream";
import { loadVoiceConfigs } from "@/lib/settings-storage";
import { saveChatImageToIndexedDB, getChatImageFromIndexedDB } from "@/lib/chat-asset-storage";
import {
    CALL_MODE_LABELS, CALL_THEMES, clearPendingCallMode, loadVoiceCallSettings, peekPendingCallMode, saveVoiceCallSettings,
    PROACTIVE_INTERVAL_OPTIONS, normalizeProactiveIntervalMin,
    type CallMode, type CallTheme, type VoiceCallSettings,
} from "@/lib/voice-call-settings";
import { isCallRecordingSupported, resolveCloudSttConfig } from "@/lib/stt-cloud";
import { useHoldToTalk } from "./use-hold-to-talk";
import { suspendKeepAliveForCall, resumeKeepAliveAfterCall } from "@/lib/use-weixin-bridge";
import { BilingualTextBlock } from "./message-bubble";
import { splitBilingualText } from "@/lib/bilingual-text";
import type { Character } from "@/lib/character-types";
import { useCallKeyboardOffsetStyle } from "./use-call-keyboard-offset";
import { CallSttWarningDialog, hideCallSttWarningPermanently, isCallSttWarningHidden } from "./call-stt-warning-dialog";
import { isAndroidBrowser, isIOSDevice } from "./voice-input-platform";
import { CallVolumeControl } from "./call-volume-control";
import { startIncomingCallVibration } from "@/lib/call-vibration";

// ── Types ───────────────────────────────────────────

type CallState =
    | "CONNECTING"
    | "IDLE"
    | "USER_SPEAKING"
    | "PROCESSING"
    | "AI_SPEAKING"
    | "ENDED";

type SubtitleEntry = {
    id: string;
    role: "user" | "assistant";
    text: string;
};

type VoiceCallScreenProps = {
    session: ChatSession;
    character: Character;
    onEnd: () => void;
    onConnect?: () => void;
    initiator?: "user" | "character";
};

function stripBilingualForSpeech(text: string): string {
    return text
        .split("\n")
        .map(line => splitBilingualText(line)?.original || line)
        .join("\n");
}

// ── Component ───────────────────────────────────────

export function VoiceCallScreen({ session, character, onEnd, onConnect, initiator = "user" }: VoiceCallScreenProps) {
    // iOS 保留 Web Speech 免提 + Web Audio 播放（麦克风会话共存的老方案）；
    // 其余设备改「按住说话 + 云端转写」，播放走媒体元素（音量键可控、无静音拨键坑）。
    // 没配 OpenAI 兼容识别时回落旧行为（安卓=文字输入）。
    const iosDeviceRef = useRef(isIOSDevice());
    const iosDevice = iosDeviceRef.current;
    const holdToTalkRef = useRef(
        !iosDeviceRef.current && isCallRecordingSupported() && resolveCloudSttConfig(session.contactId) !== null,
    );
    const holdToTalk = holdToTalkRef.current;
    const androidTextInputOnlyRef = useRef(isAndroidBrowser() && !holdToTalkRef.current);
    const androidTextInputOnly = androidTextInputOnlyRef.current;
    const playCallAudio = playAudioBlobViaMediaElement;
    const keyboardOffsetStyle = useCallKeyboardOffsetStyle();
    const [callState, setCallState] = useState<CallState>("CONNECTING");
    const hasConnectedRef = useRef(false);
    const [callDuration, setCallDuration] = useState(0);
    const [subtitles, setSubtitles] = useState<SubtitleEntry[]>([]);
    const [interimText, setInterimText] = useState("");
    const [isMuted, setIsMuted] = useState(false);
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [typedText, setTypedText] = useState("");
    const [bgImageResolved, setBgImageResolved] = useState<string | null>(null);
    const [showSttWarning, setShowSttWarning] = useState(false);

    // ── 通话模式 / 主题 / 背景 / 各模式音色 ──
    const callModeRef = useRef<CallMode>(peekPendingCallMode());
    useEffect(() => { clearPendingCallMode(); }, []);
    const [callSettings, setCallSettings] = useState<VoiceCallSettings>(() => loadVoiceCallSettings());
    const callSettingsRef = useRef(callSettings);
    callSettingsRef.current = callSettings;
    const [menuOpen, setMenuOpen] = useState(false);
    const [customBg, setCustomBg] = useState<string | null>(null);
    const updateCallSettings = (patch: Partial<VoiceCallSettings>) => {
        setCallSettings(prev => {
            const next = { ...prev, ...patch };
            saveVoiceCallSettings(next);
            return next;
        });
    };
    useEffect(() => {
        if (!callSettings.bgId) { setCustomBg(null); return; }
        let alive = true;
        getChatImageFromIndexedDB(callSettings.bgId).then(url => { if (alive) setCustomBg(url); });
        return () => { alive = false; };
    }, [callSettings.bgId]);
    const pickCallBackground = async (file: File | undefined) => {
        if (!file) return;
        try { updateCallSettings({ bgId: await saveChatImageToIndexedDB(file) }); } catch { /* ignore */ }
    };
    const resolveCallVoice = () => {
        const s = callSettingsRef.current;
        const id = callModeRef.current === "whisper" ? s.voiceWhisper : s.voiceDaily;
        if (id) {
            const found = loadVoiceConfigs().find(v => v.id === id);
            if (found) return found;
        }
        return resolveVoiceConfig(session.contactId);
    };
    const finalBg = customBg || bgImageResolved;
    const palette = CALL_THEMES[finalBg ? "night" : callSettings.theme];

    const sttRef = useRef<STTSession | null>(null);
    const audioAbortRef = useRef<(() => void) | null>(null);
    const timerRef = useRef<NodeJS.Timeout | null>(null);
    const callStartRef = useRef<number>(0);
    const stateRef = useRef<string>("CONNECTING");
    const interimTextRef = useRef<string>("");  // ref 版本，闭包安全
    const sttWarningShownRef = useRef(false);
    // 通话中主动开口：自用户上次开口以来已主动说了几次
    const proactiveCountRef = useRef(0);
    // 每轮对话的序号：用户在对方思考时改口，旧的一轮作废
    const turnSeqRef = useRef(0);
    const subtitleScrollRef = useRef<HTMLDivElement>(null);
    const messagesRef = useRef<ChatMessage[]>([]);
    const _initUi = resolveUserIdentity(session.contactId, "chat");
    const userNameRef = useRef<string>(_initUi?.name || "你");

    // Keep refs in sync
    useEffect(() => { stateRef.current = callState; }, [callState]);

    // 来电等待接听：循环振动（开关在聊天主页，iOS 网页不支持自动无效果）
    useEffect(() => {
        if (initiator !== "character" || callState !== "CONNECTING") return;
        const stop = startIncomingCallVibration();
        return stop;
    }, [initiator, callState]);

    // Pause WeChat keep-alive while the call holds the mic/audio; restore on exit.
    useEffect(() => {
        suspendKeepAliveForCall();
        return () => { resumeKeepAliveAfterCall(); };
    }, []);

    // 通话音频会话 + 卸载兜底：不经挂断键退出（返回聊天页/切会话/组件被销毁）时，
    // 把识别、在途播放与音频会话全部释放。此前识别的自动重启循环在卸载后条件
    // 恒成立（stateRef 停在 IDLE），会在后台无限自我重启，麦克风永不归还，
    // 整页音频被钉在通话模式（语音条/试听音量巨大且音量键失灵）。
    useEffect(() => {
        setCallAudioSessionActive(true);
        return () => {
            stateRef.current = "ENDED";
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            setCallAudioSessionActive(false);
        };
    }, []);
    useEffect(() => { interimTextRef.current = interimText; }, [interimText]);

    const showSttCompatibilityWarning = useCallback(() => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttWarningShownRef.current || isCallSttWarningHidden()) return;
        sttWarningShownRef.current = true;
        setShowSttWarning(true);
    }, [androidTextInputOnly]);

    const handleNeverShowSttWarning = useCallback(() => {
        hideCallSttWarningPermanently();
        setShowSttWarning(false);
    }, []);

    // Scroll subtitles to bottom on change
    useEffect(() => {
        if (subtitleScrollRef.current) {
            subtitleScrollRef.current.scrollTop = subtitleScrollRef.current.scrollHeight;
        }
    }, [subtitles, interimText]);

    // ── Resolve voiceBackground from IndexedDB ──────

    useEffect(() => {
        if (!session.voiceBackground) {
            setBgImageResolved(null);
            return;
        }
        if (session.voiceBackground.startsWith("data:") || session.voiceBackground.startsWith("http")) {
            setBgImageResolved(session.voiceBackground);
            return;
        }
        // IndexedDB ID
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(session.voiceBackground!).then(dataUrl => {
                if (dataUrl) setBgImageResolved(dataUrl);
            });
        });
    }, [session.voiceBackground]);

    // ── Call timer ───────────────────────────────────

    useEffect(() => {
        if (callState === "CONNECTING" || callState === "ENDED") return;

        if (!callStartRef.current) {
            callStartRef.current = Date.now();
        }

        timerRef.current = setInterval(() => {
            setCallDuration(Math.floor((Date.now() - callStartRef.current) / 1000));
        }, 1000);

        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [callState]);

    // ── Connecting animation (3s fake dial) ─────────

    useEffect(() => {
        cancelFollowUp(session.id);

        // Resolve user name
        const ui = resolveUserIdentity(session.contactId, "chat");
        userNameRef.current = ui?.name || "你";

        // Load existing messages for context
        messagesRef.current = loadChatMessages(session.id);

        // Insert system message (skip if already exists from strict mode remount)
        const lastMsg = messagesRef.current[messagesRef.current.length - 1];
        const initRole = initiator === "character" ? "assistant" : "user";
        if (!lastMsg || !(lastMsg.content.includes("发起了语音通话"))) {
            const callMsg = initiator === "character"
                ? `[我向${userNameRef.current}发起了语音通话]`
                : `[我向${character.name}发起了语音通话]`;
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: initRole,
                content: callMsg,
            });
            messagesRef.current = [...messagesRef.current, sysMsg];
        }

        // User-initiated: auto-connect after 3s fake dial
        // Character-initiated: wait for user to accept
        let connectTimer: NodeJS.Timeout | undefined;
        if (initiator !== "character") {
            connectTimer = setTimeout(() => {
                setCallState("IDLE");
            }, 3000);
        }

        return () => {
            if (connectTimer) clearTimeout(connectTimer);
            if (timerRef.current) clearInterval(timerRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Track first connect
    useEffect(() => {
        if (callState !== "CONNECTING" && !hasConnectedRef.current) {
            hasConnectedRef.current = true;
        }
    }, [callState]);

    // ── Format time MM:SS ───────────────────────────

    const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
    };

    // ── State label ─────────────────────────────────

    const stateLabel = (): string => {
        switch (callState) {
            case "CONNECTING": return initiator === "character" ? "来电..." : "正在呼叫...";
            case "IDLE": return isMuted ? "已静音" : "通话中";
            case "USER_SPEAKING": return "正在聆听...";
            case "PROCESSING": return "对方正在思考...";
            case "AI_SPEAKING": return "对方正在说话...";
            case "ENDED": return "通话已结束";
        }
    };

    // ── AI response processing (same logic as chat-room) ──

    const processAIResponse = useCallback((aiResponseText: string): { cleanParts: string[]; stateValues: StateValue[] } => {
        // Use shared parseAIResponse for full rich media support (stickers, quotes, etc.)
        const previousState = getLatestCharacterStateValues(session.contactId);

        const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(aiResponseText, previousState);

        // 自定义状态栏渲染戳：不盖的话 custom 模式下 [状态栏] 原文按 markdown 渲染，看着像掉格式
        const statusRegionMode = statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(session.id))
            ? ("custom" as const)
            : undefined;

        // Filter out non-chat action types (voice_call, video_call, poke, etc.)
        const chatParts = parts.filter(p =>
            !p.mediaType || !["voice_call", "video_call", "poke", "accept_red_packet", "decline_red_packet", "accept_transfer", "decline_transfer", "accept_payment_request", "decline_payment_request"].includes(p.mediaType)
        );

        // Save messages to storage
        if (chatParts.length === 0 && (statusPanel || innerMonologue)) {
            const aiMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: "",
                statusPanel,
                statusRegionMode,
                innerMonologue,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
            });
            messagesRef.current = [...messagesRef.current, aiMsg];
        } else {
            const newMsgs = chatParts.map((part, idx) =>
                pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: part.content,
                    mediaType: part.mediaType,
                    mediaData: part.mediaData,
                    statusPanel: idx === 0 && statusPanel ? statusPanel : undefined,
                    statusRegionMode: idx === 0 && statusPanel ? statusRegionMode : undefined,
                    innerMonologue: idx === 0 && innerMonologue ? innerMonologue : undefined,
                    stateValues: idx === 0 && stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues: idx === 0 ? freshStateValues : undefined,
                })
            );
            messagesRef.current = [...messagesRef.current, ...newMsgs];
        }

        // Return clean text parts for TTS (exclude rich media content)
        const cleanParts = chatParts
            .filter(p => !p.mediaType && p.content.trim())
            .map(p => p.content);

        return { cleanParts, stateValues };
    }, [session.id, session.contactId]);

    // ── Full conversation turn ──────────────────────

    const runConversationTurn = useCallback(async (userText?: string, options?: { silenceSec?: number }) => {
        const turnSeq = ++turnSeqRef.current;
        // 1. Save user message (skip for initial greeting)
        if (userText) {
            // 用户开口：主动开口计数清零
            proactiveCountRef.current = 0;
            // 改口时若有在途播放，先停掉
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            const userMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: userText,
            });
            messagesRef.current = [...messagesRef.current, userMsg];

            // Add user subtitle
            setSubtitles(prev => [...prev, { id: userMsg.id, role: "user", text: userText }]);
        }

        // 2. Switch to PROCESSING（同步写 ref，识别回调能立刻知道正在思考）
        stateRef.current = "PROCESSING";
        setCallState("PROCESSING");
        setInterimText("");

        try {
            // 3. Generate AI response
            // 主动开口：附一句沉默提示（只进本次请求，不写入聊天记录）
            const contextMessages: ChatMessage[] = options?.silenceSec
                ? [...messagesRef.current, {
                    id: `_call_silence_${Date.now()}`,
                    sessionId: session.id,
                    role: "system",
                    content: `[通话中对方沉默了约${options.silenceSec}秒没有说话，你可以自然地接话，比如问问对方还在不在、接着刚才的话题或换个话题]`,
                    status: "sent",
                    createdAt: new Date().toISOString(),
                } as ChatMessage]
                : messagesRef.current;
            const aiResponseText = flattenCompletionResult(await generateChatCompletion(session, contextMessages, {
                appTags: ["chat", "voice", callModeRef.current],
            }));

            // Bail if call ended during generation
            if (stateRef.current === "ENDED") return;
            // 生成期间用户改口：这一轮作废，结果不入库
            if (turnSeq !== turnSeqRef.current) return;

            // 4. Process response
            const { cleanParts } = processAIResponse(aiResponseText);
            const displayText = cleanParts.join("\n");
            const speechText = stripBilingualForSpeech(displayText);

            if (!displayText) {
                setCallState("IDLE");
                return;
            }

            // 5. Add AI subtitle
            const subtitleId = `ai-${Date.now()}`;
            setSubtitles(prev => [...prev, { id: subtitleId, role: "assistant", text: displayText }]);

            // 6. TTS
            // 开始说话前停掉思考期间的监听，避免把角色自己的声音录进去
            stateRef.current = "AI_SPEAKING";
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            setInterimText("");
            setCallState("AI_SPEAKING");

            const voiceConfig = resolveCallVoice();
            if (voiceConfig) {
                if (stateRef.current === "ENDED" || turnSeq !== turnSeqRef.current) return;
                try {
                    // 逐句合成 + 边合成边播：第一句出来就出声，不等整段
                    const stream = playSpeechStream(speechText, voiceConfig, playCallAudio);
                    audioAbortRef.current = stream.abort;
                    await stream.promise;
                    audioAbortRef.current = null;
                } catch (e) {
                    console.warn("[VoiceCall] TTS failed:", e);
                }
            }

            if (stateRef.current !== "ENDED" && turnSeq === turnSeqRef.current) {
                setCallState("IDLE");
            }
        } catch (error: any) {
            console.error("[VoiceCall] Error:", error);
            if (turnSeq !== turnSeqRef.current) return; // 已被改口的新一轮取代
            if (stateRef.current !== "ENDED") {
                setSubtitles(prev => [...prev, {
                    id: `err-${Date.now()}`,
                    role: "assistant",
                    text: `⚠️ ${error?.message || "发送失败"}`,
                }]);
                setCallState("IDLE");
            }
        }
    }, [session, processAIResponse, playCallAudio]);

    // ── Auto-listen: 进入 IDLE 自动开始监听 ────────

    const startListening = useCallback(() => {
        if (holdToTalk) return; // 按住说话模式不用 Web Speech 自动监听
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        setInterimText("");
        interimTextRef.current = "";

        const stt = createSTTSession({
            onInterim: (text) => {
                setInterimText(text);
                interimTextRef.current = text;
                // 有中间结果 → 切到 USER_SPEAKING
                if (stateRef.current === "IDLE") {
                    setCallState("USER_SPEAKING");
                }
            },
            onFinal: (text) => {
                sttRef.current = null;
                interimTextRef.current = "";
                if (text.trim()) {
                    runConversationTurn(text.trim());
                } else {
                    setInterimText("");
                    setCallState("IDLE");
                }
            },
            onError: (error) => {
                console.warn("[VoiceCall] STT error:", error);
                sttRef.current = null;
                setInterimText("");
                showSttCompatibilityWarning();
                // 严重错误，回到 IDLE（会触发重新监听）
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    setCallState("IDLE");
                }
            },
            onNoSpeech: () => {
                // 没检测到语音 → 静默重新开始监听
                sttRef.current = null;
                showSttCompatibilityWarning();
                if (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING") {
                    // 短暂延迟后重启，避免快速循环
                    setTimeout(() => {
                        if (stateRef.current === "IDLE") {
                            startListening();
                        }
                    }, 300);
                }
            },
            onEnd: () => {
                // 没有 finalText 也没有 no-speech → 用 interimRef 兜底
                sttRef.current = null;
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    const fallback = interimTextRef.current;
                    if (fallback.trim()) {
                        runConversationTurn(fallback.trim());
                    } else {
                        setInterimText("");
                        setCallState("IDLE");
                    }
                }
            },
        }, "zh-CN");

        sttRef.current = stt;

        if (stt.isSupported) {
            stt.start();
        } else {
            sttRef.current = null;
            showSttCompatibilityWarning();
        }
    }, [androidTextInputOnly, holdToTalk, runConversationTurn, session.contactId, showSttCompatibilityWarning]);

    // IDLE 时自动开启监听（按住说话模式无自动监听，识别只在按住期间发生）
    useEffect(() => {
        if (holdToTalk) return;
        if (inputMode === "text" && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
            setInterimText("");
        }
        if (!androidTextInputOnly && inputMode === "voice" && callState === "IDLE" && !isMuted) {
            // 短暂延迟让 UI 过渡完成
            const timer = setTimeout(() => {
                if (stateRef.current === "IDLE") {
                    startListening();
                }
            }, 500);
            return () => clearTimeout(timer);
        }
        // 静音时停止监听
        if (isMuted && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
    }, [androidTextInputOnly, holdToTalk, callState, isMuted, inputMode, startListening]);

    // ── 打断：对方思考或说话时，立刻停下并转为听用户说 ──
    const interruptTurn = useCallback(() => {
        if (stateRef.current !== "PROCESSING" && stateRef.current !== "AI_SPEAKING") return;
        turnSeqRef.current += 1; // 在途的生成 / 播放作废
        if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
        if (typeof window !== "undefined" && window.speechSynthesis) window.speechSynthesis.cancel();
        stateRef.current = "IDLE";
        setCallState("IDLE");
    }, []);

    const handleInputModeToggle = useCallback(() => {
        if (androidTextInputOnly) {
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
            return;
        }
        if (inputMode === "voice") {
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
        } else {
            setInputMode("voice");
        }
    }, [androidTextInputOnly, inputMode]);

    const handleTextSubmit = useCallback(() => {
        const text = typedText.trim();
        // 对方思考或说话时也允许发送：发送即打断
        if (!text || (callState !== "IDLE" && callState !== "PROCESSING" && callState !== "AI_SPEAKING")) return;
        interruptTurn();
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        setTypedText("");
        runConversationTurn(text);
    }, [typedText, callState, runConversationTurn, interruptTurn]);

    // 按住说话（非 iOS）：按下录音，松开转写后走对话轮
    const holdInput = useHoldToTalk({
        characterId: session.contactId,
        // 对方思考或说话时按住说话 = 打断
        canStart: () => stateRef.current === "IDLE" || stateRef.current === "PROCESSING" || stateRef.current === "AI_SPEAKING",
        onRecordingStart: () => {
            interruptTurn();
            setInterimText("");
            if (stateRef.current === "IDLE") setCallState("USER_SPEAKING");
        },
        onTranscribeStart: () => {
            if (stateRef.current === "USER_SPEAKING") setCallState("PROCESSING");
        },
        onTranscript: (text) => { void runConversationTurn(text); },
        onError: () => {
            if (stateRef.current === "USER_SPEAKING" || stateRef.current === "PROCESSING") {
                setCallState("IDLE");
            }
        },
    });

    // ── 通话中主动开口：用户沉默时角色先说话 ──
    // 间隔可选 1/3/5/10/20 分钟；用户每次发言后重新计时，且最多主动开口一次
    const silenceAnchorRef = useRef(0);
    const silenceTargetMsRef = useRef(0);
    const prevCallStateRef = useRef<CallState>("CONNECTING");
    const typedTextRef = useRef("");
    typedTextRef.current = typedText;

    // 读取主动搭话设置（间隔按分钟存，换算成毫秒只做一次）
    const proactiveEnabled = callSettings.proactiveEnabled !== false; // 默认开启
    const proactiveIntervalMin = normalizeProactiveIntervalMin(callSettings.proactiveIntervalMin);
    const proactiveIntervalMs = proactiveIntervalMin * 60 * 1000;

    useEffect(() => {
        const prev = prevCallStateRef.current;
        prevCallStateRef.current = callState;
        if (callState !== "IDLE") return;
        if (prev === "USER_SPEAKING") return; // 噪音触发的聆听又回到空闲：不重新计时
        
        // 主动搭话关闭时不计时
        if (!proactiveEnabled) {
            silenceAnchorRef.current = 0;
            silenceTargetMsRef.current = 0;
            return;
        }
        
        silenceAnchorRef.current = Date.now();
        silenceTargetMsRef.current = proactiveIntervalMs;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [callState, proactiveEnabled, proactiveIntervalMs]);

    const callLive = callState !== "CONNECTING" && callState !== "ENDED";
    useEffect(() => {
        if (!callLive || !proactiveEnabled) return;
        const timer = setInterval(() => {
            if (stateRef.current !== "IDLE") return;
            if (interimTextRef.current.trim()) return; // 用户正在说话
            if (typedTextRef.current.trim()) return; // 正在打字不算沉默
            if (proactiveCountRef.current >= 1) return; // 你每次发言后最多主动开口一次，等你回复后才重新计数
            if (!silenceAnchorRef.current) return;
            const elapsed = Date.now() - silenceAnchorRef.current;
            if (elapsed < silenceTargetMsRef.current) return;
            proactiveCountRef.current += 1;
            // 先占住状态再停识别，避免识别回调把状态拉回 IDLE
            stateRef.current = "PROCESSING";
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            void runConversationTurn(undefined, { silenceSec: Math.round(elapsed / 1000) });
        }, 1000);
        return () => clearInterval(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [callLive, runConversationTurn, proactiveEnabled]);

    // ── Hangup ──────────────────────────────────────

    const handleHangup = useCallback(() => {
        setCallState("ENDED");

        // Stop any ongoing STT
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }

        // Stop any ongoing audio playback
        if (audioAbortRef.current) {
            audioAbortRef.current();
            audioAbortRef.current = null;
        }

        // Stop browser TTS
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }

        const endMsg = pushChatMessage({
            sessionId: session.id,
            role: "user",
            content: `[我挂断了语音通话]`,
            mediaData: { callDuration: formatTime(callDuration) },
        });
        messagesRef.current = [...messagesRef.current, endMsg];

        // Delay then close
        setTimeout(() => onEnd(), 1500);
    }, [session.id, callDuration, onEnd]);

    // ── Render ──────────────────────────────────────

    return (
        <div
            className={`absolute inset-0 z-[100] flex flex-col overflow-hidden call-keyboard-shift ${palette.light ? "vc-light" : "vc-dark"}`}
            style={{
                ...keyboardOffsetStyle,
                color: palette.ai,
                background: finalBg ? `url(${finalBg}) center/cover no-repeat` : palette.bg,
            }}
        >
            <style>{`
                .vc-seg, .vc-seg * { color: inherit !important; }
                .vc-light .ui-call-btn { background: rgba(0,0,0,0.06) !important; color: #222 !important; }
                .vc-light .ui-call-btn-danger { background: #e5484d !important; color: #fff !important; }
                .vc-light .ui-call-mic { background: rgba(0,0,0,0.08) !important; color: #222 !important; }
                .vc-light button[aria-label="打断对方，我来说"] { color: #222 !important; border-color: rgba(0,0,0,0.3) !important; background: rgba(0,0,0,0.05) !important; }
                .vc-light .gcall-topbar-title, .vc-light .gcall-topbar-sub { color: #222 !important; }
                .vc-light .call-volume-btn { color: #222 !important; }
            `}</style>
            {finalBg && (
                <div className="call-overlay absolute inset-0 z-0" data-has-image="" />
            )}

            <CallVolumeControl />

            <button
                type="button"
                onClick={() => setMenuOpen(v => !v)}
                aria-label="通话设置"
                style={{ position: "absolute", top: "calc(var(--safe-area-top, 44px) + 10px)", right: 108, zIndex: 1000, width: 36, height: 36, borderRadius: 18, border: "none", background: "transparent", color: "inherit", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", fontSize: 24, lineHeight: 1 }}
            >⋯</button>
            {menuOpen && (
                <div
                    style={{ position: "absolute", top: "calc(var(--safe-area-top, 44px) + 54px)", right: 12, left: 12, zIndex: 1001, maxHeight: "60vh", overflow: "auto", padding: 16, borderRadius: 16, background: palette.light ? "#fff" : "#1b1d24", color: palette.light ? "#222" : "#fff", boxShadow: "0 10px 30px rgba(0,0,0,0.25)", fontSize: 14, display: "flex", flexDirection: "column", gap: 14 }}
                >
                    <div>
                        <div style={{ opacity: 0.6, fontSize: 12, marginBottom: 6 }}>主题</div>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                            {(Object.keys(CALL_THEMES) as CallTheme[]).map(key => (
                                <button key={key} type="button" onClick={() => updateCallSettings({ theme: key })}
                                    style={{ padding: "6px 12px", borderRadius: 14, border: callSettings.theme === key ? "1.5px solid #7A6A9A" : "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit", cursor: "pointer" }}>
                                    {CALL_THEMES[key].label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div>
                        <div style={{ opacity: 0.6, fontSize: 12, marginBottom: 6 }}>背景图（默认白底）</div>
                        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                            <label style={{ padding: "6px 12px", borderRadius: 14, border: "1px solid rgba(128,128,128,0.35)", cursor: "pointer" }}>
                                选择图片
                                <input type="file" accept="image/*" style={{ display: "none" }} onChange={e => { void pickCallBackground(e.target.files?.[0]); e.target.value = ""; }} />
                            </label>
                            {callSettings.bgId && (
                                <button type="button" onClick={() => updateCallSettings({ bgId: undefined })}
                                    style={{ padding: "6px 12px", borderRadius: 14, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit", cursor: "pointer" }}>清除</button>
                            )}
                        </div>
                        <div style={{ opacity: 0.5, fontSize: 11, marginTop: 4 }}>使用背景图时界面自动切为夜间配色</div>
                    </div>
                    {(["daily", "whisper"] as CallMode[]).map(mode => {
                        const key = mode === "daily" ? "voiceDaily" : "voiceWhisper";
                        return (
                            <div key={mode}>
                                <div style={{ opacity: 0.6, fontSize: 12, marginBottom: 6 }}>{CALL_MODE_LABELS[mode].title} · 语音</div>
                                <select
                                    value={callSettings[key] || ""}
                                    onChange={e => updateCallSettings({ [key]: e.target.value || undefined })}
                                    style={{ width: "100%", padding: "8px 10px", borderRadius: 10, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit" }}
                                >
                                    <option value="">沿用角色绑定的语音</option>
                                    {loadVoiceConfigs().map(v => (
                                        <option key={v.id} value={v.id}>{v.name || v.provider}{v.defaultVoice ? ` · ${v.defaultVoice}` : ""}</option>
                                    ))}
                                </select>
                            </div>
                        );
                    })}
                    
                    {/* 主动搭话设置 */}
                    <div>
                        <div style={{ opacity: 0.6, fontSize: 12, marginBottom: 8 }}>主动搭话</div>
                        
                        {/* 开关行 */}
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                            <span style={{ fontSize: 13 }}>
                                {proactiveEnabled
                                    ? `已开启 · 你沉默 ${proactiveIntervalMin} 分钟后对方开口一次`
                                    : "已关闭 · 对方不会主动开口"}
                            </span>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={proactiveEnabled}
                                aria-label="主动搭话开关"
                                onClick={() => updateCallSettings({ proactiveEnabled: !proactiveEnabled })}
                                style={{
                                    width: 50, height: 28, borderRadius: 14, border: "none", cursor: "pointer",
                                    background: proactiveEnabled ? "#7A6A9A" : "rgba(128,128,128,0.3)",
                                    position: "relative", transition: "background 0.2s"
                                }}
                            >
                                <span style={{
                                    position: "absolute", top: 3, left: proactiveEnabled ? 25 : 3,
                                    width: 22, height: 22, borderRadius: 11, background: "#fff",
                                    transition: "left 0.2s", boxShadow: "0 1px 3px rgba(0,0,0,0.2)"
                                }} />
                            </button>
                        </div>
                        
                        {/* 间隔选择：五档刻度拉杆，刻度也可直接点 */}
                        {proactiveEnabled && (
                            <div style={{ padding: "12px 12px 10px", background: "rgba(128,128,128,0.08)", borderRadius: 10 }}>
                                <input
                                    type="range"
                                    min={0}
                                    max={PROACTIVE_INTERVAL_OPTIONS.length - 1}
                                    step={1}
                                    value={Math.max(0, PROACTIVE_INTERVAL_OPTIONS.indexOf(proactiveIntervalMin))}
                                    onChange={(e) => {
                                        const next = PROACTIVE_INTERVAL_OPTIONS[Number(e.target.value)];
                                        if (next) updateCallSettings({ proactiveIntervalMin: next });
                                    }}
                                    aria-label="主动搭话间隔"
                                    style={{ width: "100%", accentColor: "#7A6A9A", cursor: "pointer", margin: 0 }}
                                />
                                <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8 }}>
                                    {PROACTIVE_INTERVAL_OPTIONS.map(min => {
                                        const active = min === proactiveIntervalMin;
                                        return (
                                            <button
                                                key={min}
                                                type="button"
                                                aria-pressed={active}
                                                onClick={() => updateCallSettings({ proactiveIntervalMin: min })}
                                                style={{
                                                    minWidth: 44, padding: "5px 0", borderRadius: 12, fontSize: 12, cursor: "pointer",
                                                    border: active ? "1.5px solid #7A6A9A" : "1px solid rgba(128,128,128,0.35)",
                                                    background: active ? "#7A6A9A" : "transparent",
                                                    color: active ? "#fff" : "inherit",
                                                    fontWeight: active ? 600 : 400,
                                                }}
                                            >
                                                {min}分钟
                                            </button>
                                        );
                                    })}
                                </div>
                                <div style={{ fontSize: 11, opacity: 0.5, marginTop: 8 }}>
                                    你每次发言后重新计时，对方最多主动开口一次
                                </div>
                            </div>
                        )}
                    </div>
                    
                    <div style={{ opacity: 0.5, fontSize: 11 }}>提示词在「设置 → 预设」中按标签管理：日常 chat/voice/daily，耳语 chat/voice/whisper。音色改动从下一句话开始生效。</div>
                </div>
            )}

            {/* Content wrapper — force white text so themes don't override call UI */}
            <div className="voicecall-controls gcall-body">
                {/* Top: Duration + Status */}
                <div className="gcall-topbar">
                    <div className="gcall-topbar-title">
                        {character.name}
                    </div>
                    <div
                        className="gcall-topbar-sub"
                        {...(callState === "CONNECTING" || callState === "PROCESSING" ? { "data-anim": "" } : {})}
                    >
                        {callState !== "CONNECTING" && callState !== "ENDED" ? `${formatTime(callDuration)} · ` : ""}
                        {stateLabel()}
                    </div>
                </div>

                {/* Center: Avatar + connecting ring */}
                <div className="flex-none flex justify-center items-center pt-[30px] pb-5">
                    <div className="relative flex items-center justify-center">
                        <div
                            className="voicecall-avatar"
                            {...(callState === "AI_SPEAKING" ? { "data-speaking": "" } : {})}
                        >
                            {character.avatar ? (
                                <img
                                    src={character.avatar}
                                    alt={character.name}
                                    className="w-full h-full object-cover"
                                />
                            ) : (
                                <span className="ts-48 text-[var(--c-icon)]">
                                    {character.name?.[0] || "?"}
                                </span>
                            )}
                        </div>
                        {callState === "CONNECTING" && (
                            <>
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite",
                                    }}
                                />
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite 0.5s",
                                    }}
                                />
                            </>
                        )}
                    </div>
                </div>

                <div className="text-center ts-18 font-semibold mb-1">
                    {character.name}
                </div>
                <div className="text-center mb-2" style={{ color: palette.sub, fontSize: 13 }}>
                    {CALL_MODE_LABELS[callModeRef.current].icon} {CALL_MODE_LABELS[callModeRef.current].title}
                </div>

                {/* Subtitle area — top fade via mask */}
                <div
                    ref={subtitleScrollRef}
                    className="voicecall-subtitle-mask flex-1 min-h-0 overflow-auto px-5 py-[10px] flex flex-col gap-2 relative"
                    {...(inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" ? { "data-text-input": "" } : {})}
                >
                    {subtitles.map((sub, i) => (
                        <div
                            key={sub.id}
                            style={{ textAlign: "center", padding: "14px 4px", borderTop: i === 0 ? "none" : `1px solid ${palette.line}` }}
                        >
                            <div style={{ fontSize: 11, letterSpacing: 1, marginBottom: 6, color: palette.sub }}>
                                {sub.role === "user" ? userNameRef.current : character.name}
                            </div>
                            <div className="vc-seg" style={{ fontSize: 15, lineHeight: 1.8, color: sub.role === "user" ? palette.user : palette.ai }}>
                                <BilingualTextBlock text={sub.text} mode="plain" className="call-subtitle-bilingual" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                            </div>
                        </div>
                    ))}

                    {/* Interim STT text */}
                    {interimText && callState === "USER_SPEAKING" && (
                        <div style={{ textAlign: "center", padding: "14px 4px", borderTop: `1px solid ${palette.line}`, color: palette.user, opacity: 0.7, fontSize: 15, lineHeight: 1.8 }}>
                            {interimText}
                        </div>
                    )}
                </div>

                {inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" && (
                    <form
                        className="call-text-input-panel voicecall-text-input-panel"
                        onSubmit={(e) => {
                            e.preventDefault();
                            handleTextSubmit();
                        }}
                    >
                        <div className="call-text-input-shell">
                            <input
                                value={typedText}
                                onChange={e => setTypedText(e.target.value)}
                                className="call-text-input"
                                placeholder={callState === "IDLE" ? "输入你想说的话..." : "发送即可打断对方..."}
                                disabled={callState !== "IDLE" && callState !== "PROCESSING" && callState !== "AI_SPEAKING"}
                            />
                            <button
                                type="submit"
                                className="call-text-send-btn"
                                disabled={!typedText.trim() || (callState !== "IDLE" && callState !== "PROCESSING" && callState !== "AI_SPEAKING")}
                                aria-label="发送"
                            >
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 19V5" />
                                    <path d="M5 12l7-7 7 7" />
                                </svg>
                            </button>
                        </div>
                    </form>
                )}

                {/* 按住说话提示/错误行 */}
                {holdToTalk && inputMode === "voice" && callState !== "CONNECTING" && callState !== "ENDED" && (
                    <div className="text-center ts-12 opacity-80 px-5">
                        {holdInput.recState === "recording" ? "松开发送"
                            : holdInput.recState === "transcribing" ? "识别中…"
                            : holdInput.error || "按住下方麦克风说话"}
                    </div>
                )}

                {/* 打断按钮：对方思考或说话时出现，点一下立刻停下，转为听用户说 */}
                {(callState === "PROCESSING" || callState === "AI_SPEAKING") && (
                    <div className="flex justify-center px-5 pt-2">
                        <button
                            type="button"
                            onClick={interruptTurn}
                            aria-label="打断对方，我来说"
                            style={{
                                padding: "10px 24px",
                                borderRadius: 22,
                                border: "1px solid rgba(255,255,255,0.45)",
                                background: "rgba(255,255,255,0.18)",
                                color: "#fff",
                                fontSize: 15,
                                fontWeight: 600,
                                cursor: "pointer",
                            }}
                        >
                            ✋ 打断，我来说
                        </button>
                    </div>
                )}

                {/* Bottom controls */}
                <div
                    className="flex justify-center items-center gap-[40px] p-5"
                    style={{ paddingBottom: "max(30px, env(safe-area-inset-bottom))" }}
                >
                    {callState !== "ENDED" && callState !== "CONNECTING" ? holdToTalk ? (
                        <>
                            {/* 输入方式切换（按住说话模式不需要持续开麦，静音位改放 Aa 切换） */}
                            <button
                                onClick={handleInputModeToggle}
                                className="ui-call-btn ui-call-btn-muted"
                                aria-label={inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                            >
                                {inputMode === "voice" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* 按住说话主按钮（文字模式下点按切回语音） */}
                            <button
                                className="ui-call-mic ui-call-mic-lg"
                                style={{ touchAction: "none" }}
                                data-state={
                                    inputMode === "text" ? "text"
                                        : holdInput.recState === "recording" ? "speaking"
                                        : callState === "IDLE" ? "idle"
                                        : "busy"
                                }
                                aria-label={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                                title={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                                {...(inputMode === "voice" ? holdInput.pressHandlers : { onClick: handleInputModeToggle })}
                            >
                                {inputMode === "text" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Hangup */}
                            <button
                                onClick={handleHangup}
                                className="ui-call-btn ui-call-btn-danger"
                                aria-label="挂断"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                        </>
                    ) : androidTextInputOnly ? (
                        <button
                            onClick={handleHangup}
                            className="ui-call-btn ui-call-btn-danger"
                            aria-label="挂断"
                        >
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                    ) : (
                        <>
                            {/* Mute button */}
                            <button
                                onClick={() => setIsMuted(!isMuted)}
                                className="ui-call-btn ui-call-btn-muted"
                                {...(isMuted ? { "data-checked": "" } : {})}
                            >
                                {isMuted ? (
                                    /* Muted: mic with diagonal */
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <line x1="1" y1="1" x2="23" y2="23" />
                                        <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                                        <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.48-.35 2.15" />
                                        <line x1="12" y1="19" x2="12" y2="23" /><line x1="8" y1="23" x2="16" y2="23" />
                                    </svg>
                                ) : (
                                    /* Active mic */
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Mic button — input mode toggle with voice-state indicator */}
                            <button
                                onClick={handleInputModeToggle}
                                className="ui-call-mic ui-call-mic-lg"
                                data-state={
                                    inputMode === "text" ? "text"
                                        : callState === "USER_SPEAKING" ? "speaking"
                                        : callState === "IDLE" ? (isMuted ? "idle-muted" : "idle")
                                        : "busy"
                                }
                                aria-label={androidTextInputOnly ? "文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                                title={androidTextInputOnly ? "安卓浏览器使用文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                            >
                                {inputMode === "text" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Hangup button */}
                            <button
                                onClick={handleHangup}
                                className="ui-call-btn ui-call-btn-danger"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                        </>
                    ) : callState === "CONNECTING" && initiator === "character" ? (
                        /* Incoming call: accept + decline */
                        <>
                            <button
                                onClick={() => {
                                    pushChatMessage({
                                        sessionId: session.id,
                                        role: "user",
                                        content: `[我拒绝了语音通话]`,
                                    });
                                    onEnd();
                                }}
                                className="ui-call-btn ui-call-btn-danger"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                            <button
                                onClick={() => setCallState("IDLE")}
                                className="ui-call-btn ui-call-btn-success"
                            >
                                {/* Phone pick-up icon */}
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                                </svg>
                            </button>
                        </>
                    ) : callState === "CONNECTING" ? (
                        /* User-initiated: show cancel only */
                        <button
                            onClick={() => {
                                pushChatMessage({
                                    sessionId: session.id,
                                    role: "user",
                                    content: `[我取消了语音通话]`,
                                });
                                onEnd();
                            }}
                            className="ui-call-btn ui-call-btn-danger"
                        >
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                    ) : (
                        /* ENDED state: show nothing, will auto-close */
                        <div className="ts-14 opacity-70">通话已结束</div>
                    )}
                </div>
            </div>

            {!androidTextInputOnly && showSttWarning && (
                <CallSttWarningDialog
                    onClose={() => setShowSttWarning(false)}
                    onNeverShow={handleNeverShowSttWarning}
                />
            )}

        </div>
    );
}
