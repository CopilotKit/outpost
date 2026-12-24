'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import type { ChatMessageData } from '@/components/qa/chat-message';
import type { ConfidenceLevel } from '@/components/qa/confidence-badge';
import type { SourceItem } from '@/components/qa/source-panel';
import { apiFetch } from '@/lib/api-fetch';

interface QAChatState {
    messages: ChatMessageData[];
    loading: boolean;
    streaming: boolean;
    error: string | null;
}

interface StreamMetadata {
    details?: string;
    confidence?: ConfidenceLevel;
    sources?: SourceItem[];
    latencyMs?: number;
}

/** A question asked, and the answer slot reserved for it. */
interface QATurn {
    userMessageId: string;
    assistantMessageId: string;
}

let nextMessageId = 1;

function generateMessageId(): string {
    return `msg-${Date.now()}-${nextMessageId++}`;
}

export function useQAChat() {
    const [state, setState] = useState<QAChatState>({
        messages: [],
        loading: false,
        streaming: false,
        error: null,
    });
    /**
     * The transcript, kept beside the state so a send reads the messages as they
     * stand now rather than as the last render saw them. Two sends in the same
     * tick would otherwise build the second history from a stale closure.
     */
    const messagesRef = useRef<ChatMessageData[]>([]);
    const abortControllerRef = useRef<AbortController | null>(null);
    /** The turn in flight. A new question supersedes it. */
    const inFlightTurnRef = useRef<QATurn | null>(null);
    /** Monotonic id of the request that owns the transcript. */
    const requestCounterRef = useRef(0);
    /** False once the component unmounts, so no state is written after that. */
    const mountedRef = useRef(true);
    /**
     * Messages of turns the model never answered — a turn that failed. They
     * stay in the transcript, where the user needs to see that no answer came,
     * but they stay out of the conversation history: the error placeholder is
     * not something the model said, and a question without an answer is not a
     * completed exchange.
     */
    const unansweredIdsRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortControllerRef.current?.abort();
        };
    }, []);

    /** Replace the transcript, keeping the mirror and the state in step. */
    const setMessages = useCallback((messages: ChatMessageData[]) => {
        messagesRef.current = messages;
        setState((prev) => ({ ...prev, messages }));
    }, []);

    const sendMessage = useCallback(
        async (text: string) => {
            const requestId = requestCounterRef.current + 1;
            requestCounterRef.current = requestId;
            const isCurrentRequest = () => requestCounterRef.current === requestId;

            // A new question supersedes the one in flight: cancel its request so
            // the old stream stops writing, and drop its unanswered turn from
            // the transcript rather than leave a question without an answer.
            const superseded = inFlightTurnRef.current;
            if (superseded) {
                setMessages(
                    messagesRef.current.filter(
                        (m) =>
                            m.id !== superseded.userMessageId &&
                            m.id !== superseded.assistantMessageId,
                    ),
                );
                abortControllerRef.current?.abort();
            }

            const userMessage: ChatMessageData = {
                id: generateMessageId(),
                role: 'user',
                content: text,
            };

            const assistantMessageId = generateMessageId();
            const assistantMessage: ChatMessageData = {
                id: assistantMessageId,
                role: 'assistant',
                content: '',
                streaming: true,
            };

            // Build conversation history from previous messages: the exchanges the
            // model actually answered, and nothing else.
            const conversationHistory = messagesRef.current
                .filter((m) => !m.streaming && !unansweredIdsRef.current.has(m.id))
                .map((m) => ({
                    role: m.role as 'user' | 'assistant',
                    content: [m.content, m.details].filter(Boolean).join('\n\n'),
                }));

            setMessages([...messagesRef.current, userMessage, assistantMessage]);
            setState((prev) => ({
                ...prev,
                loading: true,
                streaming: true,
                error: null,
            }));

            const abortController = new AbortController();
            abortControllerRef.current = abortController;
            inFlightTurnRef.current = {
                userMessageId: userMessage.id,
                assistantMessageId,
            };

            try {
                const response = await apiFetch('/api/qa', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        question: text,
                        conversationHistory,
                    }),
                    signal: abortController.signal,
                });

                if (!response.ok) {
                    throw new Error(`API returned ${response.status}`);
                }

                const reader = response.body?.getReader();
                if (!reader) {
                    throw new Error('No response body');
                }

                const decoder = new TextDecoder();
                let fullContent = '';
                let pending = '';
                let completed = false;
                let metadata: StreamMetadata = {};

                while (true) {
                    const { done, value } = await reader.read();
                    pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
                    const lines = pending.split('\n');
                    pending = done ? '' : (lines.pop() ?? '');

                    for (const line of lines) {
                        if (!line.startsWith('data: ')) continue;
                        const data = line.slice(6);

                        if (data.trim() === '[DONE]') {
                            completed = true;
                            continue;
                        }

                        try {
                            const parsed = JSON.parse(data);
                            if (parsed.type === 'token') {
                                fullContent += parsed.text;
                                if (!mountedRef.current) return;
                                // A newer request owns the transcript now, so this
                                // one writes nothing.
                                if (isCurrentRequest()) {
                                    setMessages(
                                        messagesRef.current.map((m) =>
                                            m.id === assistantMessageId
                                                ? { ...m, content: fullContent }
                                                : m,
                                        ),
                                    );
                                }
                            } else if (parsed.type === 'metadata') {
                                metadata = {
                                    details: parsed.details,
                                    confidence: parsed.confidence,
                                    sources: parsed.sources,
                                    latencyMs: parsed.latencyMs,
                                };
                            }
                        } catch {
                            throw new Error('Invalid response stream');
                        }
                    }
                    if (done) break;
                }
                if (!completed) throw new Error('Response stream ended before completion');

                // A newer request took over while this one was streaming: it owns
                // the transcript now, so this one writes nothing.
                if (!isCurrentRequest()) {
                    setMessages(
                        messagesRef.current.filter(
                            (m) => m.id !== userMessage.id && m.id !== assistantMessageId,
                        ),
                    );
                    unansweredIdsRef.current.delete(userMessage.id);
                    unansweredIdsRef.current.delete(assistantMessageId);
                    return;
                }

                // Finalize the message with metadata
                setMessages(
                    messagesRef.current.map((m) =>
                        m.id === assistantMessageId
                            ? {
                                  ...m,
                                  content: fullContent,
                                  streaming: false,
                                  details: metadata.details,
                                  confidence: metadata.confidence,
                                  sources: metadata.sources,
                                  latencyMs: metadata.latencyMs,
                              }
                            : m,
                    ),
                );
                setState((prev) => ({ ...prev, loading: false, streaming: false }));
                inFlightTurnRef.current = null;
            } catch (error) {
                const isAbort =
                    error instanceof Error &&
                    (error.name === 'AbortError' || error.name === 'CanceledError');

                // The turn produced no answer, so it is not conversation.
                unansweredIdsRef.current.add(userMessage.id);
                unansweredIdsRef.current.add(assistantMessageId);

                if (!mountedRef.current) return;

                if (isAbort || !isCurrentRequest()) {
                    // Cancelled or superseded: the turn is dropped from the
                    // transcript rather than left without an answer.
                    setMessages(
                        messagesRef.current.filter(
                            (m) => m.id !== userMessage.id && m.id !== assistantMessageId,
                        ),
                    );
                    unansweredIdsRef.current.delete(userMessage.id);
                    unansweredIdsRef.current.delete(assistantMessageId);
                    if (isCurrentRequest()) {
                        // The request was aborted without being superseded — the
                        // network dropped it. It still owns the transcript, so it
                        // stops loading.
                        setState((prev) => ({ ...prev, loading: false, streaming: false }));
                        inFlightTurnRef.current = null;
                    }
                    return;
                }

                const errorMessage =
                    error instanceof Error ? error.message : 'An unexpected error occurred';

                // A failed turn stays visible — the user needs to see that the
                // answer never came — but it is not replayed as history.
                setMessages(
                    messagesRef.current.map((m) =>
                        m.id === assistantMessageId
                            ? {
                                  ...m,
                                  content:
                                      'Sorry, something went wrong generating a response. Please try again.',
                                  streaming: false,
                                  confidence: 'LOW' as ConfidenceLevel,
                              }
                            : m,
                    ),
                );
                setState((prev) => ({
                    ...prev,
                    loading: false,
                    streaming: false,
                    error: errorMessage,
                }));
                inFlightTurnRef.current = null;
            }
        },
        [setMessages],
    );

    const clearConversation = useCallback(() => {
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        // Invalidate the request in flight: its late writes must not land.
        requestCounterRef.current += 1;
        inFlightTurnRef.current = null;
        unansweredIdsRef.current.clear();
        messagesRef.current = [];
        setState({
            messages: [],
            loading: false,
            streaming: false,
            error: null,
        });
    }, []);

    return {
        messages: state.messages,
        loading: state.loading,
        streaming: state.streaming,
        error: state.error,
        sendMessage,
        clearConversation,
    };
}
