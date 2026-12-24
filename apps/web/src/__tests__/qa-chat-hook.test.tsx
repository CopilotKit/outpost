import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useQAChat } from '@/hooks/use-qa-chat';

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

function createMockSSEResponse(events: string[]): Response {
    const text = events.join('\n\n') + '\n\n';
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(text));
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

describe('useQAChat', () => {
    beforeEach(() => {
        mockFetch.mockReset();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('starts with empty state', () => {
        const { result } = renderHook(() => useQAChat());

        expect(result.current.messages).toEqual([]);
        expect(result.current.loading).toBe(false);
        expect(result.current.streaming).toBe(false);
        expect(result.current.error).toBeNull();
    });

    it('adds user message and streams AI response', async () => {
        mockFetch.mockResolvedValue(
            createMockSSEResponse([
                'data: {"type":"token","text":"Hello "}',
                'data: {"type":"token","text":"world!"}',
                'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":500}',
                'data: [DONE]',
            ]),
        );

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            await result.current.sendMessage('Hi there');
        });

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
        });

        // Should have user message + AI response
        expect(result.current.messages).toHaveLength(2);
        expect(result.current.messages[0].role).toBe('user');
        expect(result.current.messages[0].content).toBe('Hi there');
        expect(result.current.messages[1].role).toBe('assistant');
        expect(result.current.messages[1].content).toBe('Hello world!');
        expect(result.current.messages[1].confidence).toBe('HIGH');
    });

    it('maintains conversation history across messages', async () => {
        // First message
        mockFetch.mockResolvedValueOnce(
            createMockSSEResponse([
                'data: {"type":"token","text":"First answer"}',
                'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":300}',
                'data: [DONE]',
            ]),
        );

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            await result.current.sendMessage('Question 1');
        });

        await waitFor(() => {
            expect(result.current.messages).toHaveLength(2);
        });

        // Second message
        mockFetch.mockResolvedValueOnce(
            createMockSSEResponse([
                'data: {"type":"token","text":"Second answer"}',
                'data: {"type":"metadata","confidence":"MEDIUM","sources":[],"latencyMs":400}',
                'data: [DONE]',
            ]),
        );

        await act(async () => {
            await result.current.sendMessage('Question 2');
        });

        await waitFor(() => {
            expect(result.current.messages).toHaveLength(4);
        });

        // The second API call should include conversation history
        const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(secondCallBody.conversationHistory).toHaveLength(2);
        expect(secondCallBody.conversationHistory[0].role).toBe('user');
        expect(secondCallBody.conversationHistory[0].content).toBe('Question 1');
        expect(secondCallBody.conversationHistory[1].role).toBe('assistant');
        expect(secondCallBody.conversationHistory[1].content).toBe('First answer');
    });

    it('retains details when SSE JSON and unicode are split across network chunks', async () => {
        const bytes = new TextEncoder().encode(
            'data: {"type":"token","text":"Use tools ✓"}\n\ndata: {"type":"metadata","details":"Verified **details**","sources":[]}\n\ndata: [DONE]\n\n',
        );
        const stream = new ReadableStream({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
                controller.close();
            },
        });
        mockFetch.mockResolvedValue(new Response(stream));
        const { result } = renderHook(() => useQAChat());
        await act(async () => {
            await result.current.sendMessage('Tools?');
        });
        expect(result.current.messages[1].content).toBe('Use tools ✓');
        expect(result.current.messages[1].details).toBe('Verified **details**');
    });

    it('clears conversation', async () => {
        mockFetch.mockResolvedValue(
            createMockSSEResponse([
                'data: {"type":"token","text":"Answer"}',
                'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":200}',
                'data: [DONE]',
            ]),
        );

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            await result.current.sendMessage('Test');
        });

        await waitFor(() => {
            expect(result.current.messages).toHaveLength(2);
        });

        act(() => {
            result.current.clearConversation();
        });

        expect(result.current.messages).toEqual([]);
        expect(result.current.loading).toBe(false);
    });

    it('handles API errors gracefully', async () => {
        mockFetch.mockResolvedValue(
            new Response(JSON.stringify({ error: 'Server error' }), {
                status: 500,
            }),
        );

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            await result.current.sendMessage('Bad request');
        });

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
        });

        // Should still have messages but with error state
        expect(result.current.messages).toHaveLength(2);
        expect(result.current.messages[1].content).toContain('something went wrong');
    });

    it('cancels the in-flight request when a new question is sent', async () => {
        const signals: AbortSignal[] = [];
        let call = 0;

        mockFetch.mockImplementation((_input: unknown, init?: RequestInit) => {
            call += 1;
            const signal = init?.signal as AbortSignal;
            signals.push(signal);

            // The first question never gets an answer: it is still in flight when
            // the second one is sent.
            if (call === 1) {
                return new Promise<Response>((_resolve, reject) => {
                    signal.addEventListener('abort', () => {
                        const error = new Error('The operation was aborted');
                        error.name = 'AbortError';
                        reject(error);
                    });
                });
            }

            return Promise.resolve(
                createMockSSEResponse([
                    'data: {"type":"token","text":"Second answer"}',
                    'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":200}',
                    'data: [DONE]',
                ]),
            );
        });

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            void result.current.sendMessage('First question');
        });

        await waitFor(() => {
            expect(signals).toHaveLength(1);
        });

        await act(async () => {
            void result.current.sendMessage('Second question');
        });

        await waitFor(() => {
            expect(signals).toHaveLength(2);
        });

        // The first request is cancelled, not merely overwritten.
        expect(signals[0].aborted).toBe(true);
        expect(signals[1].aborted).toBe(false);

        // The cancelled turn leaves the transcript: only the answered one is shown.
        await waitFor(() => {
            expect(result.current.messages).toHaveLength(2);
            expect(result.current.messages[1].content).toBe('Second answer');
        });
        expect(result.current.messages[0].content).toBe('Second question');

        // The cancelled question is not offered to the model as history.
        const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(secondCallBody.conversationHistory).toEqual([]);
    });

    it('drops the superseded turn even when the cancelled request never settles', async () => {
        const signals: AbortSignal[] = [];

        // A fetch that ignores the abort signal: the first request never
        // settles, so nothing cleans up after it.
        mockFetch.mockImplementationOnce((_input: unknown, init?: RequestInit) => {
            signals.push(init?.signal as AbortSignal);
            return new Promise<Response>(() => {});
        });
        mockFetch.mockImplementationOnce((_input: unknown, init?: RequestInit) => {
            signals.push(init?.signal as AbortSignal);
            return Promise.resolve(
                createMockSSEResponse([
                    'data: {"type":"token","text":"Second answer"}',
                    'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":200}',
                    'data: [DONE]',
                ]),
            );
        });

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            void result.current.sendMessage('First question');
        });

        await waitFor(() => {
            expect(signals).toHaveLength(1);
        });

        await act(async () => {
            void result.current.sendMessage('Second question');
        });

        await waitFor(() => {
            expect(result.current.messages).toHaveLength(2);
            expect(result.current.messages[1].content).toBe('Second answer');
        });

        // The cancelled question leaves the transcript: no question without an
        // answer, and no bubble that streams forever.
        expect(signals[0].aborted).toBe(true);
        expect(result.current.messages[0].content).toBe('Second question');
    });

    it('does not replay the error placeholder as conversation history', async () => {
        mockFetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: 'Server error' }), {
                status: 500,
            }),
        );
        mockFetch.mockResolvedValueOnce(
            createMockSSEResponse([
                'data: {"type":"token","text":"Second answer"}',
                'data: {"type":"metadata","confidence":"HIGH","sources":[],"latencyMs":200}',
                'data: [DONE]',
            ]),
        );

        const { result } = renderHook(() => useQAChat());

        await act(async () => {
            await result.current.sendMessage('Bad request');
        });

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
        });

        // The failure is visible in the transcript.
        expect(result.current.messages).toHaveLength(2);
        expect(result.current.messages[1].content).toContain('something went wrong');

        await act(async () => {
            await result.current.sendMessage('Second question');
        });

        await waitFor(() => {
            expect(result.current.messages).toHaveLength(4);
        });

        // The placeholder is not something the model said, so it is not history.
        const secondCallBody = JSON.parse(mockFetch.mock.calls[1][1].body);
        expect(secondCallBody.conversationHistory).toEqual([]);
        // And it never reaches the model, whatever shape the history takes.
        expect(mockFetch.mock.calls[1][1].body).not.toContain('something went wrong');
    });
});
