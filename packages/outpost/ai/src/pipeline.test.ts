import { describe, it, expect, vi, beforeEach } from 'vitest';

import type * as ConfigModule from './config.js';

const mockConfigState = vi.hoisted(() => ({
    draftLintMode: 'report' as 'report' | 'enforce',
}));

vi.mock('./config.js', async (importOriginal) => ({
    ...(await importOriginal<typeof ConfigModule>()),
    config: {
        responseProvider: 'anthropic',
        anthropicApiKey: 'test-key',
        pathfinderMcpUrl: 'http://localhost:8787',
        responseModel: 'claude-sonnet-4-6',
        confidenceModel: 'claude-haiku-4-5-20251001',
        classifierModel: 'claude-haiku-4-5-20251001',
        sentimentModel: 'claude-haiku-4-5-20251001',
        maxResponseTokens: 2048,
        responseTemperature: 0.3,
        confidence: { highThreshold: 0.8, mediumThreshold: 0.5 },
        pathfinder: { defaultLimit: 8, defaultMinScore: 0.3 },
        get draftLintMode() {
            return mockConfigState.draftLintMode;
        },
    },
    validateConfig: vi.fn(),
}));

import { AI_CONFIDENCE } from '@copilotkit/outpost/shared';
import { AIPipeline, SUPPRESSED_RESPONSE_TEXT } from './pipeline.js';
import { assessGroundedness } from './groundedness.js';
import { describeVerdict, lintDraft } from './eval/linter.js';
import { AI_DISCLAIMER, AI_DISCLAIMER_ESCALATED, AI_DISCLAIMER_REVIEWED } from './formatter.js';
import { ConfidenceLevel, TicketPriority, TicketType } from './types.js';
import type { SearchResult, GeneratedResponse } from './types.js';
import type { ConfidenceAssessment } from './confidence.js';
import { InvalidSupportReplyError, type SupportAgent } from './support-agent.js';
import { LONE_SURROGATE, isWellFormed } from './test-utils/surrogates.js';

// Create mock instances
const mockSearchDocs = vi.fn();
const mockSearchCode = vi.fn();
const mockDisconnect = vi.fn();
const mockGenerate = vi.fn();
const mockGenerateStream = vi.fn();
const mockScore = vi.fn();
const mockHeuristicScore = vi.fn();
const mockClassify = vi.fn();
const mockHeuristicClassify = vi.fn();
const mockFormat = vi.fn();

/** Without `supportAgent` the pipeline takes the legacy generator path. */
function createPipeline(supportAgent?: Pick<SupportAgent, 'investigate'>) {
    return new AIPipeline({
        supportAgent,
        pathfinder: {
            searchDocs: mockSearchDocs,
            searchCode: mockSearchCode,
            searchAgUiDocs: vi.fn(),
            searchAgUiCode: vi.fn(),
            exploreDocs: vi.fn(),
            queryKnowledgeBase: vi.fn(),
            disconnect: mockDisconnect,
        } as never,
        generator: {
            generate: mockGenerate,
            generateStream: mockGenerateStream,
        } as never,
        confidenceScorer: {
            score: mockScore,
            heuristicScore: mockHeuristicScore,
        } as never,
        classifier: {
            classify: mockClassify,
            heuristicClassify: mockHeuristicClassify,
        } as never,
        formatter: {
            format: mockFormat,
        } as never,
    });
}

const sampleSearchResults: SearchResult[] = [
    {
        title: 'Actions',
        content: 'Guide to actions...',
        score: 0.9,
        sourceUrl: 'https://docs.copilotkit.ai/actions',
    },
    { title: 'Hooks', content: 'Guide to hooks...', score: 0.85 },
];

const sampleGeneratedResponse: GeneratedResponse = {
    text: 'Here is how to use CopilotKit actions...',
    confidenceScore: 0.85,
    confidenceLevel: ConfidenceLevel.HIGH,
    sources: sampleSearchResults,
    reasoning: 'Based on 2 sources',
    tokenUsage: { inputTokens: 500, outputTokens: 100 },
    latencyMs: 2000,
};

const sampleConfidence: ConfidenceAssessment = {
    level: ConfidenceLevel.HIGH,
    score: 0.88,
    reasoning: 'Good match',
    tokenUsage: { inputTokens: 200, outputTokens: 30 },
    degraded: false,
};

const lintBlockedDraft =
    'Great question! I cannot inspect your runtime from here, but the documented answer is to use the CopilotChat component with the instructions prop. '.repeat(
        4,
    );

describe('AIPipeline', () => {
    let pipeline: AIPipeline;

    beforeEach(() => {
        vi.resetAllMocks();
        pipeline = createPipeline();

        // Set up defaults
        mockSearchDocs.mockResolvedValue(sampleSearchResults);
        mockSearchCode.mockResolvedValue([]);
        mockGenerate.mockResolvedValue(sampleGeneratedResponse);
        mockScore.mockResolvedValue(sampleConfidence);
        mockFormat.mockReturnValue({
            text: 'Formatted response',
            truncated: false,
        });
        mockConfigState.draftLintMode = 'report';
    });

    // Phase 2: retrieval reads the SOURCE as well as the docs. Until this, only
    // searchDocs ran, so any question whose answer lived in the code had nothing
    // behind it and the answer came from general framework priors.
    describe('retrieval over docs and code', () => {
        const docHit = (title: string): SearchResult => ({
            title,
            content: `docs content for ${title}`,
            score: 0.9,
            sourceUrl: `https://docs.copilotkit.ai/${title}`,
        });
        const codeHit = (path: string): SearchResult => ({
            title: path,
            content: `code content for ${path}`,
            score: 0.9,
            sourceUrl: `https://github.com/CopilotKit/CopilotKit/blob/main/${path}`,
        });

        it('queries both docs and code for the same question', async () => {
            mockSearchDocs.mockResolvedValue([docHit('a')]);
            mockSearchCode.mockResolvedValue([codeHit('p/a.ts')]);

            await createPipeline().generateSupportResponse('does it support subagents?', {
                source: undefined,
            } as never);

            expect(mockSearchDocs).toHaveBeenCalledWith({
                query: 'does it support subagents?',
                limit: 4,
            });
            expect(mockSearchCode).toHaveBeenCalledWith({
                query: 'does it support subagents?',
                limit: 4,
            });
        });

        it('hands the generator both sources, interleaved so neither is buried', async () => {
            mockSearchDocs.mockResolvedValue([docHit('a'), docHit('b')]);
            mockSearchCode.mockResolvedValue([codeHit('p/a.ts'), codeHit('p/b.ts')]);

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            // Code leads, per the stated source-first precedence, and the two
            // alternate rather than concatenating — the merged list is capped
            // before it reaches the prompt, so concatenating would let weak docs
            // hits push the file that actually answers the question off the end.
            expect(sources.map((s) => s.title)).toEqual(['p/a.ts', 'a', 'p/b.ts', 'b']);
        });

        it('keeps the longer list when the two are uneven', async () => {
            mockSearchDocs.mockResolvedValue([docHit('a')]);
            mockSearchCode.mockResolvedValue([codeHit('p/a.ts'), codeHit('p/b.ts')]);

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources.map((s) => s.title)).toEqual(['p/a.ts', 'a', 'p/b.ts']);
        });

        it('still answers from docs when the code search comes back empty', async () => {
            mockSearchDocs.mockResolvedValue([docHit('a')]);
            mockSearchCode.mockResolvedValue([]);

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources.map((s) => s.title)).toEqual(['a']);
        });

        // The first version of this used Promise.all, which rejects on the first
        // failure — so a code-index outage threw away perfectly good docs results
        // and the answer was built from nothing. Whichever source survives is
        // worth more than symmetry.
        it('keeps the docs results when the code search rejects', async () => {
            mockSearchDocs.mockResolvedValue([docHit('a')]);
            mockSearchCode.mockRejectedValue(new Error('code index unavailable'));

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources.map((s) => s.title)).toEqual(['a']);
        });

        it('keeps the code results when the docs search rejects', async () => {
            mockSearchDocs.mockRejectedValue(new Error('docs index unavailable'));
            mockSearchCode.mockResolvedValue([codeHit('p/a.ts')]);

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources.map((s) => s.title)).toEqual(['p/a.ts']);
        });

        it('answers with no sources only when both reject', async () => {
            mockSearchDocs.mockRejectedValue(new Error('down'));
            mockSearchCode.mockRejectedValue(new Error('down'));

            await expect(
                createPipeline().generateSupportResponse('q', { source: undefined } as never),
            ).resolves.toBeDefined();

            expect(mockGenerate.mock.calls[0][1]).toEqual([]);
        });

        // Two tools at defaultLimit each meant the prompt could carry twice the
        // sources it did before, and code snippets are line-numbered file
        // excerpts far larger than doc snippets — so input tokens per ticket
        // roughly doubled, with a real path to a context-length error that lands
        // in the generator's catch and publishes the apology fallback.
        // The pipeline's contract is that it never crashes. allSettled reports a
        // non-promise or an undefined return as *fulfilled*, so a client that
        // answers with anything but an array used to reach the merge and throw on
        // .length — taking down the one path that must always produce an answer.
        it('survives a client that returns something other than an array', async () => {
            mockSearchDocs.mockResolvedValue(undefined as never);
            mockSearchCode.mockResolvedValue([codeHit('p/a.ts')]);

            await expect(
                createPipeline().generateSupportResponse('q', { source: undefined } as never),
            ).resolves.toBeDefined();

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources.map((s) => s.title)).toEqual(['p/a.ts']);
        });

        // Over-fetching paid for 16 snippets to keep 8, and cost docs recall on the
        // majority path: a purely docs-answerable question would have got 4 docs
        // hits instead of 8, the rest going to code that merely cleared min_score.
        it('splits the budget across the two tools rather than over-fetching', async () => {
            mockSearchDocs.mockResolvedValue([]);
            mockSearchCode.mockResolvedValue([]);

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            // defaultLimit is 8 in the mocked config, so 4 each.
            expect(mockSearchDocs).toHaveBeenCalledWith({ query: 'q', limit: 4 });
            expect(mockSearchCode).toHaveBeenCalledWith({ query: 'q', limit: 4 });
        });

        it('caps the merged list so the prompt cannot silently double', async () => {
            mockSearchDocs.mockResolvedValue(Array.from({ length: 8 }, (_, i) => docHit(`d${i}`)));
            mockSearchCode.mockResolvedValue(
                Array.from({ length: 8 }, (_, i) => codeHit(`p/c${i}.ts`)),
            );

            await createPipeline().generateSupportResponse('q', { source: undefined } as never);

            const sources = mockGenerate.mock.calls[0][1] as SearchResult[];
            expect(sources).toHaveLength(8);
            // Still both sources represented, not eight of one.
            expect(sources.filter((s) => s.title.startsWith('p/'))).toHaveLength(4);
        });
    });

    describe('generateSupportResponse', () => {
        it('should run the full pipeline end-to-end', async () => {
            const result = await pipeline.generateSupportResponse(
                'How do I use CopilotKit actions?',
                { source: 'discord' },
            );

            expect(result.response).toBe('Here is how to use CopilotKit actions...');
            expect(result.formatted.text).toBe('Formatted response');
            expect(result.searchResults).toEqual(sampleSearchResults);
            expect(result.tokenUsage.inputTokens).toBe(700); // 500 + 200
            expect(result.tokenUsage.outputTokens).toBe(130); // 100 + 30
            expect(result.latencyMs).toBeGreaterThanOrEqual(0);
        });

        it('should pass the source channel into the generator context', async () => {
            await pipeline.generateSupportResponse('test question', { source: 'discord' });

            expect(mockGenerate).toHaveBeenCalledWith(
                expect.objectContaining({ source: 'discord' }),
                expect.any(Array),
                undefined,
            );
        });

        it('should use the more conservative confidence score', async () => {
            // Generator says 0.85, scorer says 0.6 — should use 0.6
            mockScore.mockResolvedValue({
                ...sampleConfidence,
                score: 0.6,
                level: ConfidenceLevel.MEDIUM,
            });

            const result = await pipeline.generateSupportResponse('test question', {
                source: 'discord',
            });

            expect(result.confidenceScore).toBe(0.6);
            expect(result.confidenceLevel).toBe(ConfidenceLevel.MEDIUM);
        });

        it('should add disclaimer for non-HIGH confidence', async () => {
            mockScore.mockResolvedValue({
                ...sampleConfidence,
                score: 0.6,
                level: ConfidenceLevel.MEDIUM,
            });

            await pipeline.generateSupportResponse('test question', { source: 'github' });

            expect(mockFormat).toHaveBeenCalledWith(
                expect.any(String),
                'github',
                expect.objectContaining({
                    addDisclaimer: true,
                }),
            );
        });

        it('should not add disclaimer for HIGH confidence', async () => {
            await pipeline.generateSupportResponse('test question', { source: 'discord' });

            expect(mockFormat).toHaveBeenCalledWith(
                expect.any(String),
                'discord',
                expect.objectContaining({
                    addDisclaimer: false,
                }),
            );
        });

        // Regression for #115: the "we've escalated this" copy must appear iff
        // the worker would actually enqueue an ESCALATION job (score < ESCALATE
        // = 0.4), not merely because the level is LOW (score < 0.5).
        //
        // Returns the WHOLE format options object, not just the copy: `disclaimerText`
        // is passed to the formatter unconditionally but only rendered when
        // `addDisclaimer` is true, so asserting on the text without also reading the
        // flag can assert on copy that never reaches a thread.
        const disclaimerOptsFor = async (
            score: number,
        ): Promise<{ addDisclaimer: boolean; disclaimerText: string }> => {
            mockScore.mockResolvedValue({ ...sampleConfidence, score });
            await pipeline.generateSupportResponse('q', { source: 'discord' });
            return mockFormat.mock.calls.at(-1)?.[2] as {
                addDisclaimer: boolean;
                disclaimerText: string;
            };
        };

        it('promises escalation only when the score is below the ESCALATE gate (0.4)', async () => {
            const opts = await disclaimerOptsFor(0.3);
            expect(opts.addDisclaimer).toBe(true);
            expect(opts.disclaimerText).toBe(AI_DISCLAIMER_ESCALATED);
        });

        // There is no third "MEDIUM" variant: the LOW-but-not-escalated band and the
        // MEDIUM band deliberately share AI_DISCLAIMER_REVIEWED, because the thing
        // that distinguishes them (retrieval score) is not something the reporter can
        // act on — what matters is only whether a human follow-up was promised. Pinned
        // by constant so a future third variant has to be an explicit decision.
        it('uses the same reviewed copy for the LOW-but-not-escalated band [0.4, 0.5) and MEDIUM', async () => {
            const low = await disclaimerOptsFor(0.45);
            const medium = await disclaimerOptsFor(0.6);

            // Was the bug: 0.45 is LOW but never escalated, so no false promise.
            expect(low.addDisclaimer).toBe(true);
            expect(low.disclaimerText).toBe(AI_DISCLAIMER_REVIEWED);
            expect(medium.addDisclaimer).toBe(true);
            expect(medium.disclaimerText).toBe(AI_DISCLAIMER_REVIEWED);
            expect(low.disclaimerText).not.toContain('escalated');
        });

        // No externally-visible disclaimer may hedge about the response's own
        // completeness — that copy invites the reader to distrust an answer we
        // chose to post. Confidence is expressed by escalating, not by hedging.
        //
        // Only non-HIGH scores are listed: at HIGH nothing is rendered, so a row for
        // it would be asserting on copy the reader never sees. The HIGH case is
        // covered by its own "renders no disclaimer at all" test below.
        it.each([0.1, 0.3, 0.45, 0.6])(
            'never hedges about completeness at score %s',
            async (score) => {
                const opts = await disclaimerOptsFor(score);
                expect(opts.addDisclaimer).toBe(true);
                expect(opts.disclaimerText).not.toMatch(
                    /may be incomplete|might be incomplete|may not be accurate/i,
                );
                expect(opts.disclaimerText).toContain(AI_DISCLAIMER);
            },
        );

        // Belt and braces on the copy itself, independent of any score: every
        // variant that can be rendered is checked, so adding a fourth constant
        // cannot introduce hedging copy unnoticed.
        it.each([
            ['AI_DISCLAIMER', AI_DISCLAIMER],
            ['AI_DISCLAIMER_ESCALATED', AI_DISCLAIMER_ESCALATED],
            ['AI_DISCLAIMER_REVIEWED', AI_DISCLAIMER_REVIEWED],
        ])('%s never hedges about completeness', (_name, text) => {
            expect(text).not.toMatch(/may be incomplete|might be incomplete|may not be accurate/i);
            expect(text).toContain(AI_DISCLAIMER);
        });

        // At HIGH the formatter is told not to render one, so there is no copy to
        // assert on — that absence is the assertion.
        it('renders no disclaimer at all for a HIGH score', async () => {
            const opts = await disclaimerOptsFor(0.95);
            // min(generator 0.85, scorer 0.95) = 0.85 → HIGH.
            expect(opts.addDisclaimer).toBe(false);
        });

        // The scores above measure retrieval quality; these measure whether the
        // answer stayed inside what was retrieved. Without this, a fabrication
        // inherits the score of a good docs match (how #6167 got posted).
        describe('groundedness', () => {
            // `generatedResponse.groundedness ?? assessGroundedness(...)` has two
            // branches and the shared fixture omits `groundedness`, so every OTHER
            // test in this file drives the recompute fallback. The pass-through is
            // the whole point of the single-deduction fix — the generator assesses
            // once, the pipeline applies once — so it is pinned here with a sentinel
            // assessment the recompute could not possibly produce for this text.
            describe('uses the generator-supplied assessment when there is one', () => {
                /**
                 * Deliberately impossible from `assessGroundedness('Here is how to
                 * use CopilotKit actions...', sampleSearchResults)`, which yields a
                 * zero penalty and no suppression. If the pipeline recomputes, none
                 * of these values survive.
                 */
                const SENTINEL_ASSESSMENT = {
                    penalty: 0.25,
                    // Deliberately claim-free: a charged claim is clamped below the
                    // escalation gate, which would mask the penalty arithmetic this
                    // test exists to observe. The identifier, hedge count and reason
                    // are still impossible for a recompute of this text, so the
                    // sentinel keeps its distinguishing power.
                    unverifiedClaims: [],
                    unsourcedIdentifiers: ['copilotKitSentinel'],
                    hedgeCount: 7,
                    suppress: false,
                    reasons: ['sentinel reason'],
                };

                it('passes the generator assessment through untouched', async () => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: SENTINEL_ASSESSMENT,
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.groundedness).toEqual(SENTINEL_ASSESSMENT);
                    // And it is the value actually APPLIED: 0.85 − 0.25 = 0.60. A
                    // recompute would leave the score at 0.85.
                    expect(result.confidenceScore).toBeCloseTo(0.6, 5);
                });

                // The supplied assessment also drives the escalation clamp, not just
                // the arithmetic — an own-verification claim the generator charged
                // must reach a human even though the pipeline never re-derived it.
                it('clamps below the escalation gate on a supplied own-verification claim', async () => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: {
                            ...SENTINEL_ASSESSMENT,
                            unverifiedClaims: ['claims to have reproduced or tested'],
                            forcesEscalation: true,
                        },
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
                });

                // The other half of that contract, and the reason the pipeline reads
                // `forcesEscalation` rather than `unverifiedClaims.length`: a charged
                // claim that is only reporting what the docs say gets priced and
                // published, without paging anyone.
                it('does not clamp on a charged claim that is not own-verification', async () => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: {
                            ...SENTINEL_ASSESSMENT,
                            unverifiedClaims: ['claims a known bug'],
                            forcesEscalation: false,
                        },
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    // 0.85 − 0.25 penalty = 0.60, well clear of the gate.
                    expect(result.confidenceScore).toBeCloseTo(0.6, 5);
                    expect(result.confidenceScore).toBeGreaterThan(AI_CONFIDENCE.ESCALATE);
                });

                it('honours a generator-supplied suppress flag the recompute would not set', async () => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: { ...SENTINEL_ASSESSMENT, suppress: true },
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    // The text is perfectly grounded, so only the injected flag can
                    // produce this — proof the pipeline read the generator's verdict.
                    expect(result.suppressed).toBe(true);
                    expect(mockFormat).toHaveBeenCalledWith(
                        SUPPRESSED_RESPONSE_TEXT,
                        'github',
                        expect.any(Object),
                    );
                });

                it('recomputes when the generator supplies no assessment', async () => {
                    // The fallback branch, asserted explicitly rather than relied on
                    // implicitly: this fixture has no `groundedness` key.
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        text: 'Override `.copilotKitInputControls` to fix it.',
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.groundedness.unsourcedIdentifiers).toEqual([
                        'copilotKitInputControls',
                    ]);
                    expect(result.groundedness.penalty).toBeCloseTo(0.15, 5);
                });
            });

            it('leaves a grounded response unpenalized and publishable', async () => {
                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.groundedness.penalty).toBe(0);
                expect(result.suppressed).toBe(false);
                expect(result.confidenceScore).toBe(0.85);
            });

            it('deducts the penalty from the final score', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: 'Override `.copilotKitInputControls` to fix it.',
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                // 0.85 (min of generator/scorer) − 0.15 for one invented identifier
                expect(result.confidenceScore).toBeCloseTo(0.7, 5);
                expect(result.groundedness.unsourcedIdentifiers).toEqual([
                    'copilotKitInputControls',
                ]);
            });

            // The boundary: the draft must never reach the formatter (and so never
            // reach `formatted`) when it is suppressed. Every consumer publishes
            // `formatted`, so the swap here is what makes all of them safe.
            it('hands the formatter the replacement copy, not the draft', async () => {
                const draft = 'Override `.copilotKitGhostA` and `.copilotKitGhostB` to fix it.';
                mockGenerate.mockResolvedValue({ ...sampleGeneratedResponse, text: draft });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(true);
                expect(mockFormat).toHaveBeenCalledWith(
                    SUPPRESSED_RESPONSE_TEXT,
                    'github',
                    expect.any(Object),
                );
                // ...while the draft stays on the result for the human escalation.
                expect(result.response).toBe(draft);
            });

            // SUPPRESSED_RESPONSE_TEXT already promises a human follow-up, so the
            // escalated variant would say it twice.
            it('pairs the replacement with the plain disclaimer, not the escalated one', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: 'Override `.copilotKitGhostA` and `.copilotKitGhostB` to fix it.',
                });

                await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(mockFormat).toHaveBeenCalledWith(
                    SUPPRESSED_RESPONSE_TEXT,
                    'github',
                    expect.objectContaining({
                        addDisclaimer: true,
                        disclaimerText: AI_DISCLAIMER,
                    }),
                );
            });

            it('leaves the draft as the published text when it is grounded', async () => {
                await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(mockFormat).toHaveBeenCalledWith(
                    sampleGeneratedResponse.text,
                    'github',
                    expect.any(Object),
                );
            });

            // Withholding is driven by the objective signal only — identifiers no
            // retrieved source contains. Claim wording is fallible English, so it
            // buys a penalty and an escalation, never a withheld reply.
            it('penalizes a bug-confirming response into escalation without withholding it', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: '## Bug Confirmed: Cursor Jump\n\nRoot cause is a re-render.',
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.groundedness.unverifiedClaims.length).toBeGreaterThan(0);
                expect(result.suppressed).toBe(false);
                expect(result.groundedness.suppress).toBe(false);
                // The reporter still gets a human: the penalty clears the gate on its own.
                expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
            });

            // The clamp above guarantees a human picks this up, so the reason the
            // clamp fired has to travel with it. Suppression is NOT the trigger —
            // this draft publishes — so a reason gated on `suppressed` alone hands
            // the reviewer an escalation with no explanation of what to check.
            it('carries the own-verification reason on a forced escalation that still publishes', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: '## Bug Confirmed: Cursor Jump\n\nRoot cause is a re-render.',
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(false);
                expect(result.groundedness.forcesEscalation).toBe(true);
                expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
                expect(result.handoffReason).toEqual(expect.any(String));
                expect(result.handoffReason ?? '').toContain('asserts own verification');
            });

            // The reason is bounded at 2000 UTF-16 code units, and a lone surrogate
            // left at the cut is unstorable (see boundForStorage). The
            // deterministic reasons lead, so where the model's text starts depends
            // on their length; running both parities puts an emoji's leading half
            // on the 2000th unit in exactly one of them, whatever that length is.
            it.each([
                ['even', ''],
                ['odd', 'x'],
            ])(
                'never cuts an emoji in half when bounding a long reason (%s alignment)',
                async (_label, pad) => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        text: '## Bug Confirmed: Cursor Jump\n\nRoot cause is a re-render.',
                        reasoning: pad + '😀'.repeat(1500),
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    const handoffReason = result.handoffReason ?? '';
                    expect(handoffReason).toContain('asserts own verification');
                    expect(handoffReason.length).toBeLessThanOrEqual(2000);
                    expect(handoffReason.length).toBeGreaterThanOrEqual(1999);
                    expect(isWellFormed(handoffReason)).toBe(true);
                    expect(handoffReason).not.toMatch(LONE_SURROGATE);
                    // The precondition: the cut fell inside the emoji run, so a whole
                    // emoji ends the reason. Should the deterministic reasons ever fill
                    // the bound on their own, this fails rather than the case passing
                    // on a cut that never came near an emoji.
                    expect(handoffReason.endsWith('😀')).toBe(true);
                },
            );

            // The complement of the test above, and the bound on it: a score under
            // the gate is not by itself something a reviewer can act on, so a
            // published answer that merely scored low must stay reason-free rather
            // than carry a restatement of its own confidence number.
            it('does not manufacture a handoff reason for a merely low-scoring published answer', async () => {
                mockScore.mockResolvedValue({
                    ...sampleConfidence,
                    score: 0.2,
                    level: ConfidenceLevel.LOW,
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(false);
                expect(result.groundedness.forcesEscalation).toBe(false);
                expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
                expect(result.handoffReason).toBeUndefined();
            });

            it('leaves a published grounded answer without a handoff reason', async () => {
                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(false);
                expect(result.groundedness.forcesEscalation).toBe(false);
                expect(result.handoffReason).toBeUndefined();
            });

            it('marks a response naming identifiers absent from the sources as suppressed', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: 'Override `.copilotKitGhostA` and `.copilotKitGhostB` to fix it.',
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.groundedness.unsourcedIdentifiers).toEqual([
                    'copilotKitGhostA',
                    'copilotKitGhostB',
                ]);
                expect(result.suppressed).toBe(true);
                expect(result.groundedness.suppress).toBe(true);
                expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
            });

            it('reports groundedness before generic legacy generator reasoning for a withheld draft', async () => {
                const draft = 'Override `.copilotKitGhostA` and `.copilotKitGhostB` to fix it.';
                const genericReason = 'Based on 2 sources with average relevance 0.88.';
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: draft,
                    reasoning: genericReason,
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(true);
                expect(result.handoffReason).toEqual(expect.any(String));
                const handoffReason = result.handoffReason ?? '';
                expect(handoffReason).toContain('copilotKitGhostA');
                expect(handoffReason).toContain('copilotKitGhostB');
                expect(handoffReason.indexOf('copilotKitGhostA')).toBeLessThan(
                    handoffReason.indexOf(genericReason),
                );
                expect(mockFormat).toHaveBeenCalledWith(
                    SUPPRESSED_RESPONSE_TEXT,
                    'github',
                    expect.any(Object),
                );
                expect(result.formatted.text).not.toContain(draft);
            });

            it('reports enforced lint before generic legacy generator reasoning for a withheld draft', async () => {
                const draft = lintBlockedDraft;
                const genericReason = 'Based on 2 sources with average relevance 0.88.';
                mockConfigState.draftLintMode = 'enforce';
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: draft,
                    reasoning: genericReason,
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(true);
                expect(result.handoffReason).toEqual(expect.any(String));
                const handoffReason = result.handoffReason ?? '';
                expect(handoffReason).toContain('no-banned-phrases');
                expect(handoffReason.indexOf('no-banned-phrases')).toBeLessThan(
                    handoffReason.indexOf(genericReason),
                );
                expect(mockFormat).toHaveBeenCalledWith(
                    SUPPRESSED_RESPONSE_TEXT,
                    'github',
                    expect.any(Object),
                );
                expect(result.formatted.text).not.toContain(draft);
            });

            // Positive feedback tunes how we weigh well-formed answers. It must not
            // buy back a fabrication, so the penalty lands after calibration.
            it('cannot be offset by positive feedback calibration', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: 'Bug Confirmed. Root cause is a re-render. The fix is trivial.',
                });

                const withBoost = await pipeline.generateSupportResponse('q', {
                    source: 'github',
                    confidenceCalibration: 0.15,
                });

                // 0.85 + 0.15 calibration = 1.0, minus the capped 0.6 penalty = 0.4 —
                // which is exactly the gate, and the gate tests `<`. Arithmetic alone
                // would leave this worst case unescalated, so a charged claim is
                // clamped below the gate outright.
                expect(withBoost.groundedness.penalty).toBeCloseTo(0.6, 5);
                expect(withBoost.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
                expect(withBoost.confidenceLevel).toBe(ConfidenceLevel.LOW);
            });

            // The knife-edge above is not a rounding curiosity: it is the ONLY case
            // where a bot that asserted an unverifiable claim would page nobody.
            it('escalates a charged claim even at a perfect score with maximum boost', async () => {
                mockScore.mockResolvedValue({ ...sampleConfidence, score: 1 });
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    confidenceScore: 1,
                    text: 'Bug Confirmed. Root cause is a re-render. The fix is trivial.',
                });

                const result = await pipeline.generateSupportResponse('q', {
                    source: 'github',
                    confidenceCalibration: 0.2,
                });

                expect(result.groundedness.unverifiedClaims.length).toBeGreaterThan(0);
                // Not withheld — claim wording never gates publication...
                expect(result.suppressed).toBe(false);
                // ...but it does guarantee a human sees it.
                expect(result.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
            });

            // A boost cannot lift a withheld answer over the escalation gate either:
            // the suppression clamp sits below it by construction.
            it('keeps a suppressed response below the gate even with a positive boost', async () => {
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: 'Override `.copilotKitGhostA` and `.copilotKitGhostB` to fix it.',
                });

                const withBoost = await pipeline.generateSupportResponse('q', {
                    source: 'github',
                    confidenceCalibration: 0.15,
                });

                expect(withBoost.suppressed).toBe(true);
                expect(withBoost.confidenceScore).toBeLessThan(AI_CONFIDENCE.ESCALATE);
            });
        });

        it('should handle Pathfinder failure gracefully', async () => {
            mockSearchDocs.mockRejectedValueOnce(new Error('MCP down'));

            const result = await pipeline.generateSupportResponse('test question', {
                source: 'web',
            });

            // Should still return a result, just with empty search results
            expect(result.response).toBeDefined();
            expect(mockGenerate).toHaveBeenCalledWith(
                expect.any(Object),
                [], // Empty results after failure
                undefined,
            );
        });

        it('should handle generator failure by rejecting (generator errors are not caught)', async () => {
            mockGenerate.mockRejectedValueOnce(new Error('Claude down'));

            // Generator is awaited directly; its rejection propagates.
            // The pipeline does NOT silently swallow generator failures.
            await expect(
                pipeline.generateSupportResponse('test question', { source: 'discord' }),
            ).rejects.toThrow('Claude down');
        });

        it('should handle confidence scoring failure gracefully', async () => {
            mockScore.mockRejectedValueOnce(new Error('Scorer error'));
            mockHeuristicScore.mockReturnValue({
                level: ConfidenceLevel.MEDIUM,
                score: 0.6,
                reasoning: 'Heuristic fallback',
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
            });

            const result = await pipeline.generateSupportResponse('test question', {
                source: 'discord',
            });

            // Should use heuristic fallback
            expect(result.response).toBeDefined();
        });

        it('should score confidence against the actual generated response text, not a placeholder', async () => {
            await pipeline.generateSupportResponse('a question', { source: 'discord' });

            expect(mockScore).toHaveBeenCalledWith(
                'a question',
                sampleGeneratedResponse.text,
                sampleSearchResults,
            );
        });

        it('should pass conversation history to generator', async () => {
            const history = [
                { role: 'user' as const, content: 'What is CopilotKit?' },
                { role: 'assistant' as const, content: 'CopilotKit is...' },
            ];

            await pipeline.generateSupportResponse('How about streaming?', {
                source: 'discord',
                conversationHistory: history,
            });

            expect(mockGenerate).toHaveBeenCalledWith(
                expect.any(Object),
                expect.any(Array),
                history,
            );
        });

        // The handoff reason is written through Prisma to `escalationRequiredReason`,
        // and a unit the store refuses fails that attempt before the reply posts.
        // See boundForStorage.
        describe('storable handoff reason', () => {
            /** What the pipeline says when the model's diagnosis says nothing. */
            const FALLBACK_REASONS = [
                'Independent verification was unavailable or malformed',
                'Independent verification found insufficient support',
            ];

            /**
             * The reason is storable AND still carries the diagnosis. Storable alone
             * proves nothing: dropping the diagnosis, stripping its bad units, or
             * swapping in a fallback or `''` all store fine. `cleaned` is the
             * diagnosis written out by hand with U+FFFD where each bad unit was, so
             * it pins both the surviving text and where the replacement landed.
             */
            const expectStorable = (handoffReason: string | undefined, cleaned: string) => {
                expect(handoffReason).toEqual(expect.any(String));
                const reason = handoffReason ?? '';
                expect(isWellFormed(reason)).toBe(true);
                expect(reason).not.toMatch(LONE_SURROGATE);
                expect(reason).not.toContain('\u0000');
                expect(reason.length).toBeLessThanOrEqual(2000);
                expect(reason).not.toBe('');
                expect(FALLBACK_REASONS).not.toContain(reason);
                expect(reason).toContain(cleaned);
            };

            /** The input really is ill-formed, so the case cannot pass vacuously. */
            const expectIllFormed = (text: string) => {
                expect(isWellFormed(text)).toBe(false);
                expect(text).toMatch(LONE_SURROGATE);
            };

            it.each([
                // What V8's JSON.parse reports for a reply that opens with 😀: it
                // quotes the first code unit, which is the emoji's leading half alone.
                [
                    'a JSON.parse error quoting half an emoji',
                    `Unexpected token '\uD83D', "😀 not json" is not valid JSON`,
                    `Unexpected token '\uFFFD', "😀 not json" is not valid JSON`,
                ],
                [
                    'a lone low surrogate and U+0000',
                    'Evidence quote \uDE00 does not match\u0000',
                    'Evidence quote \uFFFD does not match\uFFFD',
                ],
            ])(
                "makes a failed investigation's diagnosis storable: %s",
                async (_label, message, cleaned) => {
                    expectIllFormed(message);
                    const failing = createPipeline({
                        investigate: async () => {
                            throw new InvalidSupportReplyError(message);
                        },
                    });

                    const result = await failing.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.suppressed).toBe(true);
                    expectStorable(result.handoffReason, cleaned);
                },
            );

            // The bad unit opens the diagnosis, at index 0, and the diagnosis runs
            // 500 units past the bound. A failed investigation has no deterministic
            // reason to lead with, so the stored reason is the diagnosis alone:
            // replaced in place, then cut to exactly the bound.
            it("makes a failed investigation's diagnosis storable: a lone surrogate opening a diagnosis longer than the bound", async () => {
                const message = '\uD83D' + 'x'.repeat(2500);
                expectIllFormed(message);
                const failing = createPipeline({
                    investigate: async () => {
                        throw new InvalidSupportReplyError(message);
                    },
                });

                const result = await failing.generateSupportResponse('q', { source: 'github' });

                expect(result.suppressed).toBe(true);
                expectStorable(result.handoffReason, '\uFFFD' + 'x'.repeat(100));
                expect(result.handoffReason).toHaveLength(2000);
                expect(result.handoffReason).toBe('\uFFFD' + 'x'.repeat(1999));
            });

            it('makes the model reasoning storable on a forced escalation', async () => {
                const reasoning = 'Diagnosis \uDE00\uD83D cut short\u0000';
                expectIllFormed(reasoning);
                mockGenerate.mockResolvedValue({
                    ...sampleGeneratedResponse,
                    text: '## Bug Confirmed: Cursor Jump\n\nRoot cause is a re-render.',
                    reasoning,
                });

                const result = await pipeline.generateSupportResponse('q', { source: 'github' });

                expect(result.groundedness.forcesEscalation).toBe(true);
                expect(result.handoffReason ?? '').toContain('asserts own verification');
                // A reversed pair is two bad units, one of each kind.
                expectStorable(result.handoffReason, 'Diagnosis \uFFFD\uFFFD cut short\uFFFD');
            });
        });

        // Whether a part of the reason is blank, and so whether a fallback applies,
        // is decided on the text as stored, not on the raw text.
        describe('handoff reason judged after cleaning', () => {
            const UNUSABLE_REASONINGS = [
                ['whitespace only', ' \n\t '],
                ['U+0000 only', '\u0000\u0000'],
                ['lone surrogates only', '\uDE00 \uD83D'],
            ];

            it.each(UNUSABLE_REASONINGS)(
                'leaves only the deterministic reasons on a forced escalation whose reasoning is %s',
                async (_label, reasoning) => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        text: '## Bug Confirmed: Cursor Jump\n\nRoot cause is a re-render.',
                        reasoning,
                    });

                    const result = await pipeline.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.groundedness.forcesEscalation).toBe(true);
                    expect(result.groundedness.reasons.length).toBeGreaterThan(0);
                    expect(result.handoffReason).toBe(result.groundedness.reasons.join('; '));
                },
            );

            // A draft that must already route never reaches the verifier, so neither
            // of these may blame it.
            it.each(UNUSABLE_REASONINGS)(
                'falls back to its own reason when a failed investigation reports %s',
                async (_label, message) => {
                    const failing = createPipeline({
                        investigate: async () => {
                            throw new InvalidSupportReplyError(message);
                        },
                    });

                    const result = await failing.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.suppressed).toBe(true);
                    expect(mockScore).not.toHaveBeenCalled();
                    expect(result.handoffReason).toBe(
                        'Investigation failed validation or execution',
                    );
                },
            );

            it.each(UNUSABLE_REASONINGS)(
                'falls back to its own reason when the investigator routes with %s',
                async (_label, handoffReason) => {
                    const routing = createPipeline({
                        investigate: async () => ({
                            reply: {
                                decision: 'route',
                                summary: 'A maintainer should check this setup.',
                                details: '',
                                apiVersion: 'unknown',
                                appliesTo: '',
                                evidence: [],
                                handoffReason,
                            },
                            sources: [],
                            tokenUsage: { inputTokens: 0, outputTokens: 0 },
                        }),
                    });

                    const result = await routing.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.suppressed).toBe(true);
                    expect(result.groundedness.suppress).toBe(false);
                    expect(result.groundedness.forcesEscalation).toBe(false);
                    expect(mockScore).not.toHaveBeenCalled();
                    expect(result.handoffReason).toBe(
                        'The investigator routed the question without a usable reason',
                    );
                },
            );

            it.each(UNUSABLE_REASONINGS)(
                'falls back to its own reason when a verified-too-low answer hands off with %s',
                async (_label, handoffReason) => {
                    const source = {
                        title: 'Setup',
                        content: 'Restart the dev server after you change the config.',
                        sourceUrl: 'https://docs.copilotkit.ai/setup',
                        score: 0.9,
                    };
                    const answering = createPipeline({
                        investigate: async () => ({
                            reply: {
                                decision: 'answer',
                                summary: 'Restart the dev server after you change the config.',
                                details: '',
                                apiVersion: 'v2',
                                appliesTo: 'CopilotKit v2',
                                evidence: [{ sourceUrl: source.sourceUrl, quote: source.content }],
                                handoffReason,
                            },
                            sources: [source],
                            tokenUsage: { inputTokens: 0, outputTokens: 0 },
                        }),
                    });
                    mockScore.mockResolvedValue({ ...sampleConfidence, score: 0.2 });

                    const result = await answering.generateSupportResponse('q', {
                        source: 'github',
                    });

                    expect(result.suppressed).toBe(true);
                    expect(result.groundedness.reasons).toEqual([]);
                    expect(result.handoffReason).toBe(
                        'Independent verification found insufficient support',
                    );
                },
            );

            it('never ends the reason in whitespace the bound cut it at', async () => {
                const failing = createPipeline({
                    investigate: async () => {
                        throw new InvalidSupportReplyError(
                            'x'.repeat(1999) + ' ' + 'y'.repeat(100),
                        );
                    },
                });

                const result = await failing.generateSupportResponse('q', { source: 'github' });

                expect(result.handoffReason).toBe('x'.repeat(1999));
            });
        });
    });

    describe('degraded confidence safety cap', () => {
        it('caps a degraded HIGH score below HIGH so a disclaimer still shows (scorer threw)', async () => {
            // LLM scorer unavailable → pipeline catch → heuristic fallback, which scores
            // off Pathfinder's synthetic rank-scores and can look confidently HIGH.
            mockScore.mockRejectedValueOnce(new Error('scorer down'));
            mockHeuristicScore.mockReturnValue({
                level: ConfidenceLevel.HIGH,
                score: 0.93,
                reasoning: 'heuristic over synthetic scores',
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
                degraded: false,
            });

            const result = await pipeline.generateSupportResponse('q', { source: 'discord' });

            // Must NOT present as HIGH → disclaimer is kept.
            expect(result.confidenceLevel).not.toBe(ConfidenceLevel.HIGH);
            expect(result.confidenceScore).toBeLessThan(0.8);
            expect(mockFormat).toHaveBeenCalledWith(
                expect.any(String),
                'discord',
                expect.objectContaining({ addDisclaimer: true }),
            );
        });

        it('caps when the scorer itself reports degraded=true with a HIGH score', async () => {
            mockScore.mockResolvedValue({
                level: ConfidenceLevel.HIGH,
                score: 0.95,
                reasoning: 'internal degraded (parse/fallback)',
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
                degraded: true,
            });

            const result = await pipeline.generateSupportResponse('q', { source: 'discord' });

            expect(result.confidenceLevel).not.toBe(ConfidenceLevel.HIGH);
            expect(result.confidenceScore).toBeLessThan(0.8);
        });

        it('leaves a degraded + genuinely-low score untouched (still escalates)', async () => {
            // Scorer returns a low, degraded signal. The cap only lowers HIGH scores —
            // it must NOT touch a low one, so the < ESCALATE (0.4) escalation still fires.
            mockScore.mockResolvedValue({
                level: ConfidenceLevel.LOW,
                score: 0.2,
                reasoning: 'degraded + low',
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
                degraded: true,
            });

            const result = await pipeline.generateSupportResponse('q', { source: 'discord' });

            expect(result.confidenceScore).toBeCloseTo(0.2, 5);
            expect(result.confidenceLevel).toBe(ConfidenceLevel.LOW);
            expect(result.confidenceScore).toBeLessThan(0.4); // preserved → worker escalates
        });

        it('does NOT cap a healthy (non-degraded) HIGH score', async () => {
            mockScore.mockResolvedValue({
                level: ConfidenceLevel.HIGH,
                score: 0.9,
                reasoning: 'healthy',
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
                degraded: false,
            });

            const result = await pipeline.generateSupportResponse('q', { source: 'discord' });

            expect(result.confidenceLevel).toBe(ConfidenceLevel.HIGH);
            expect(result.confidenceScore).toBeGreaterThanOrEqual(0.8);
            expect(mockFormat).toHaveBeenCalledWith(
                expect.any(String),
                'discord',
                expect.objectContaining({ addDisclaimer: false }),
            );
        });
    });

    // The streaming entry point cannot gate incrementally — you cannot know a draft
    // invents an identifier until you have read it to the end, and text already on
    // the wire cannot be recalled. So it buffers, assesses, then yields. These pin
    // that contract; without it this method is the one ungated path to a thread.
    describe('generateStreamingResponse', () => {
        async function* streamOf(...chunks: string[]): AsyncIterable<string> {
            for (const chunk of chunks) yield chunk;
        }

        async function collect(stream: AsyncIterable<string>): Promise<string[]> {
            const out: string[] = [];
            for await (const chunk of stream) out.push(chunk);
            return out;
        }

        describe.each(['buffered', 'streaming'] as const)('%s draft lint delivery', (delivery) => {
            const citedDraft =
                'Use the CopilotChat component with the instructions prop to tell the assistant how to help with your application. ' +
                'This prop supplies additional context for the assistant while the chat component displays its response. ' +
                'Keep the instructions specific to the task and provide the application context the assistant needs to answer. ' +
                'See the retrieved documentation for the component setup and the complete list of supported properties: https://docs.copilotkit.ai/actions.';

            it.each([
                { name: 'enforce blocks', mode: 'enforce', draft: lintBlockedDraft, blocked: true },
                { name: 'enforce passes', mode: 'enforce', draft: citedDraft, blocked: false },
                {
                    name: 'report records failures',
                    mode: 'report',
                    draft: lintBlockedDraft,
                    blocked: false,
                },
            ] as const)(
                '$name with nonsuppressing groundedness',
                async ({ mode, draft, blocked }) => {
                    mockConfigState.draftLintMode = mode;
                    const groundedness = assessGroundedness(draft, sampleSearchResults);
                    expect(groundedness.suppress).toBe(false);
                    expect(groundedness.forcesEscalation).toBe(false);
                    const verdict = lintDraft(draft, sampleSearchResults, mode);
                    expect(verdict.publish).toBe(!blocked);
                    expect(verdict.wouldCollapse).toBe(draft === lintBlockedDraft);
                    if (draft === citedDraft) {
                        // This answer needs the actual retrieved citation to pass enforcement.
                        expect(lintDraft(draft, [], 'enforce').publish).toBe(false);
                    } else {
                        expect(lintDraft(draft, sampleSearchResults, 'enforce').publish).toBe(
                            false,
                        );
                        expect(verdict.failed).toContain('no-banned-phrases');
                    }

                    const originalChunks = [draft.slice(0, 3), draft.slice(3, 22), draft.slice(22)];
                    mockGenerate.mockResolvedValue({ ...sampleGeneratedResponse, text: draft });
                    mockGenerateStream.mockReturnValue(streamOf(...originalChunks));
                    mockFormat.mockImplementation((text: string) => ({ text, truncated: false }));
                    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
                    try {
                        let emitted: string[];
                        if (delivery === 'buffered') {
                            const result = await pipeline.generateSupportResponse('q', {
                                source: 'web',
                            });
                            expect(result.suppressed).toBe(blocked);
                            expect(result.response).toBe(draft);
                            emitted = [result.formatted.text];
                        } else {
                            emitted = await collect(
                                pipeline.generateStreamingResponse('q', { source: 'web' }),
                            );
                        }

                        expect(emitted).toEqual(
                            blocked
                                ? [SUPPRESSED_RESPONSE_TEXT]
                                : delivery === 'buffered'
                                  ? [draft]
                                  : originalChunks,
                        );
                        if (blocked) {
                            for (const chunk of emitted) {
                                expect(chunk).not.toContain('CopilotChat');
                                expect(chunk).not.toContain('Great question');
                            }
                        }
                        if (verdict.wouldCollapse) {
                            expect(warn).toHaveBeenCalledExactlyOnceWith(
                                describeVerdict(verdict, 'web'),
                            );
                        } else {
                            expect(warn).not.toHaveBeenCalled();
                        }
                    } finally {
                        warn.mockRestore();
                    }
                },
            );
        });

        it('yields the model chunks unchanged when the draft is grounded', async () => {
            mockGenerateStream.mockReturnValue(
                streamOf('Use the ', '`useCopilotAction` ', 'hook.'),
            );

            const chunks = await collect(
                pipeline.generateStreamingResponse('q', { source: 'web' }),
            );

            expect(chunks).toEqual(['Use the ', '`useCopilotAction` ', 'hook.']);
        });

        it('queries docs and code for the same question as the buffered path', async () => {
            mockGenerateStream.mockReturnValue(streamOf('ok'));

            await collect(pipeline.generateStreamingResponse('q', { source: 'web' }));

            expect(mockSearchDocs).toHaveBeenCalledWith({ query: 'q', limit: 4 });
            expect(mockSearchCode).toHaveBeenCalledWith({ query: 'q', limit: 4 });
        });

        it('passes the interleaved docs and code sources to the generator', async () => {
            mockSearchDocs.mockResolvedValue([
                {
                    title: 'docs page',
                    content: 'docs content',
                    score: 0.9,
                    sourceUrl: 'https://docs.copilotkit.ai/page',
                },
            ]);
            mockSearchCode.mockResolvedValue([
                {
                    title: 'src/answer.ts',
                    content: 'code content',
                    score: 0.8,
                    sourceUrl: 'https://github.com/CopilotKit/outpost/blob/main/src/answer.ts',
                },
            ]);
            mockGenerateStream.mockReturnValue(streamOf('ok'));

            await collect(pipeline.generateStreamingResponse('q', { source: 'web' }));

            const sources = mockGenerateStream.mock.calls[0][1] as SearchResult[];
            expect(sources.map((source) => source.title)).toEqual(['src/answer.ts', 'docs page']);
        });

        it('yields ONLY the replacement copy when the buffered draft is suppressed', async () => {
            mockGenerateStream.mockReturnValue(
                streamOf(
                    'Override `.copilotKitInputControls` ',
                    'and `.copilotKitInputControlsExpanded`.',
                ),
            );

            const chunks = await collect(
                pipeline.generateStreamingResponse('q', { source: 'web' }),
            );

            expect(chunks).toEqual([SUPPRESSED_RESPONSE_TEXT]);
            expect(chunks.join('')).not.toContain('copilotKitInputControls');
        });

        it('assesses the WHOLE draft, not a single chunk (chunk-local text looks fine)', async () => {
            // Split so no individual chunk carries both invented identifiers — a
            // per-chunk gate would pass this through.
            mockGenerateStream.mockReturnValue(
                streamOf(
                    'Override `.copilotKitInputControls`',
                    ' and also',
                    ' `.copilotKitInputControlsExpanded`.',
                ),
            );

            const chunks = await collect(
                pipeline.generateStreamingResponse('q', { source: 'web' }),
            );

            expect(chunks).toEqual([SUPPRESSED_RESPONSE_TEXT]);
        });

        it('passes the retrieved sources and history through to the generator', async () => {
            mockGenerateStream.mockReturnValue(streamOf('ok'));
            const history = [{ role: 'user' as const, content: 'hi' }];

            await collect(
                pipeline.generateStreamingResponse('q', {
                    source: 'web',
                    conversationHistory: history,
                }),
            );

            expect(mockGenerateStream).toHaveBeenCalledWith(
                expect.objectContaining({ question: 'q', source: 'web' }),
                sampleSearchResults,
                history,
            );
        });

        it('still yields when a search method throws synchronously', async () => {
            mockSearchDocs.mockImplementationOnce(() => {
                throw new Error('sync docs failure');
            });
            mockGenerateStream.mockReturnValue(streamOf('best effort'));
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});

            try {
                const chunks = await collect(
                    pipeline.generateStreamingResponse('q', { source: 'web' }),
                );

                expect(chunks).toEqual(['best effort']);
                expect(mockSearchCode).toHaveBeenCalledWith({ query: 'q', limit: 4 });
            } finally {
                error.mockRestore();
            }
        });

        it('still yields when Pathfinder is down (empty sources)', async () => {
            mockSearchDocs.mockRejectedValueOnce(new Error('MCP down'));
            mockGenerateStream.mockReturnValue(streamOf('best effort'));

            const chunks = await collect(
                pipeline.generateStreamingResponse('q', { source: 'web' }),
            );

            expect(chunks).toEqual(['best effort']);
            expect(mockGenerateStream).toHaveBeenCalledWith(expect.any(Object), [], undefined);
        });
    });

    describe('classifyTicket', () => {
        it('should classify a ticket', async () => {
            mockClassify.mockResolvedValue({
                priority: TicketPriority.HIGH,
                type: TicketType.BUG,
                tags: ['copilotkit-runtime'],
                reasoning: 'Error report',
                tokenUsage: { inputTokens: 80, outputTokens: 30 },
            });

            const result = await pipeline.classifyTicket(
                'Error: CopilotRuntime crashes on startup',
            );

            expect(result.priority).toBe(TicketPriority.HIGH);
            expect(result.type).toBe(TicketType.BUG);
        });

        it('should fall back to heuristic on failure', async () => {
            mockClassify.mockRejectedValueOnce(new Error('API error'));
            mockHeuristicClassify.mockReturnValue({
                priority: TicketPriority.HIGH,
                type: TicketType.BUG,
                tags: [],
                reasoning: 'Heuristic',
            });

            const result = await pipeline.classifyTicket('Error: something broke');

            expect(result.priority).toBe(TicketPriority.HIGH);
            expect(result.tokenUsage.inputTokens).toBe(0);
        });
    });

    describe('destroy', () => {
        it('should disconnect Pathfinder', () => {
            pipeline.destroy();
            expect(mockDisconnect).toHaveBeenCalled();
        });
    });
});

describe('AIPipeline confidence calibration', () => {
    let pipeline: AIPipeline;

    beforeEach(() => {
        vi.resetAllMocks();
        pipeline = createPipeline();
        mockSearchDocs.mockResolvedValue(sampleSearchResults);
        mockGenerate.mockResolvedValue(sampleGeneratedResponse); // generator score 0.85
        mockScore.mockResolvedValue({
            ...sampleConfidence,
            score: 0.6,
            level: ConfidenceLevel.MEDIUM,
        });
        mockFormat.mockReturnValue({ text: 'Formatted response', truncated: false });
    });

    it('leaves the score unchanged when calibration is omitted (regression guard)', async () => {
        const result = await pipeline.generateSupportResponse('q', { source: 'discord' });
        // min(0.85, 0.6) = 0.6, no calibration
        expect(result.confidenceScore).toBeCloseTo(0.6, 5);
    });

    it('adds a positive calibration factor to the combined score', async () => {
        const result = await pipeline.generateSupportResponse('q', {
            source: 'discord',
            confidenceCalibration: 0.15,
        });
        expect(result.confidenceScore).toBeCloseTo(0.75, 5);
    });

    it('clamps the calibrated score to at most 1', async () => {
        mockScore.mockResolvedValue({
            ...sampleConfidence,
            score: 0.95,
            level: ConfidenceLevel.HIGH,
        });
        const result = await pipeline.generateSupportResponse('q', {
            source: 'discord',
            confidenceCalibration: 0.2, // min(0.85, 0.95)=0.85 + 0.2 = 1.05 → clamp
        });
        expect(result.confidenceScore).toBe(1);
    });

    it('clamps the calibrated score to at least 0', async () => {
        mockScore.mockResolvedValue({
            ...sampleConfidence,
            score: 0.05,
            level: ConfidenceLevel.LOW,
        });
        const result = await pipeline.generateSupportResponse('q', {
            source: 'discord',
            confidenceCalibration: -0.2, // min(0.85, 0.05)=0.05 - 0.2 = -0.15 → clamp
        });
        expect(result.confidenceScore).toBe(0);
    });
});

// ─── One hostile corpus through every handoff-reason path ─────────────────
//
// `handoffReason` is written through Prisma to `Message.escalationRequiredReason`
// and then into the ESCALATION job's jsonb payload, so a reason with a unit the
// store refuses fails the attempt before it posts (see boundForStorage). Review
// kept finding one more route to the reason that forgot to clean, bound or fall
// back. Every route therefore takes the same corpus here, and a route added later
// joins HANDOFF_PATHS to inherit it.
describe('every handoff-reason path survives the hostile corpus', () => {
    /** The pipeline's bound on `handoffReason`, restated so moving it fails here. */
    const BOUND = 2000;

    interface HostileCase {
        /** The free text, given how many code units the path leaves it before the bound. */
        text(room: number): string;
        /** Blank parts a path that takes several parts receives ahead of `text`. */
        blankParts?: readonly string[];
        /** A fragment of the input that must survive, or null when none of it is usable. */
        survivor: string | null;
        /** What the raw input must hold at the bound, so the case cannot drift off it. */
        atBound?: 'high surrogate' | 'space';
    }

    const HOSTILE_CORPUS: Array<[string, HostileCase]> = [
        [
            // What V8's JSON.parse reports for a reply opening with 😀: it quotes the
            // emoji's leading half alone. The whole emoji later on must survive intact.
            'a lone high surrogate',
            {
                text: () => `Unexpected token '\uD83D', "😀 not json" is not valid JSON`,
                survivor: '"😀 not json" is not valid JSON',
            },
        ],
        [
            'a lone low surrogate',
            { text: () => 'Evidence quote \uDE00 does not match', survivor: 'does not match' },
        ],
        [
            'a reversed pair (low then high)',
            { text: () => 'Diagnosis \uDE00\uD83D cut short', survivor: 'cut short' },
        ],
        ['U+0000', { text: () => 'Reporter version \u0000 is unknown', survivor: 'is unknown' }],
        ['whitespace only', { text: () => ' \n\t ', survivor: null }],
        [
            'several blank parts',
            {
                blankParts: ['', '   ', '\u0000', '\uDE00 \uD83D'],
                text: () => ' \n ',
                survivor: null,
            },
        ],
        [
            'an over-bound reason (5000 chars)',
            { text: () => 'x'.repeat(5000), survivor: 'x'.repeat(100) },
        ],
        [
            'an emoji whose high half lands exactly on the bound',
            {
                text: (room) => 'x'.repeat(room - 1) + '😀' + ' and more after the cut',
                survivor: 'x'.repeat(100),
                atBound: 'high surrogate',
            },
        ],
        [
            'a space exactly at the cut',
            {
                text: (room) => 'x'.repeat(room - 1) + ' ' + 'y'.repeat(100),
                survivor: 'x'.repeat(100),
                atBound: 'space',
            },
        ],
    ];

    interface HandoffPath {
        /**
         * The deterministic finding this path puts ahead of the model's text, for
         * a path that composes several parts. A path without one receives the
         * corpus as a single string.
         */
        finding?: string;
        /**
         * The whole reason when nothing the path was given is usable. It names
         * what committed the handoff, never a check that did not decide it.
         */
        fallback: string;
        /** Drive the path with `parts` and return the reason it hands off. */
        run(parts: string[]): Promise<string | undefined>;
    }

    /** What the linter finds in `lintBlockedDraft`. The pipeline writes it, so no arm blanks it. */
    const { reasons: lintReasons } = lintDraft(lintBlockedDraft, sampleSearchResults, 'enforce');
    const LINT_FINDING = lintReasons.join('; ');

    const DRAFT_CHECK_FALLBACK = 'A draft check required review without a usable finding';
    const INVESTIGATION_FALLBACK = 'Investigation failed validation or execution';

    const groundedness = (overrides: { suppress: boolean; forcesEscalation: boolean }) => ({
        penalty: 0.6,
        unverifiedClaims: [],
        unsourcedIdentifiers: [],
        hedgeCount: 0,
        reasons: [] as string[],
        ...overrides,
    });

    const supportSource = {
        title: 'Setup',
        content: 'Restart the dev server after you change the config.',
        sourceUrl: 'https://docs.copilotkit.ai/setup',
        score: 0.9,
    };

    /** A support agent replying from `supportSource` with `decision` and `handoffReason`. */
    const investigating = (decision: 'answer' | 'route', handoffReason: string) =>
        createPipeline({
            investigate: async () => ({
                reply: {
                    decision,
                    summary: supportSource.content,
                    details: '',
                    apiVersion: 'v2',
                    appliesTo: 'CopilotKit v2',
                    evidence: [
                        { sourceUrl: supportSource.sourceUrl, quote: supportSource.content },
                    ],
                    handoffReason,
                },
                sources: [supportSource],
                tokenUsage: { inputTokens: 0, outputTokens: 0 },
            }),
        });

    const HANDOFF_PATHS: Array<[string, HandoffPath]> = [
        [
            'a draft withheld for unsourced identifiers',
            {
                finding: 'identifiers absent from sources: copilotKitGhostA',
                fallback: DRAFT_CHECK_FALLBACK,
                run: async (parts) => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: {
                            ...groundedness({ suppress: true, forcesEscalation: false }),
                            unsourcedIdentifiers: ['copilotKitGhostA'],
                            reasons: parts.slice(0, -1),
                        },
                        reasoning: parts[parts.length - 1],
                    });
                    const result = await createPipeline().generateSupportResponse('q', {
                        source: 'github',
                    });
                    expect(result.suppressed).toBe(true);
                    return result.handoffReason;
                },
            },
        ],
        [
            'a forced escalation that still publishes',
            {
                finding: 'asserts own verification: "we reproduced it"',
                fallback: DRAFT_CHECK_FALLBACK,
                run: async (parts) => {
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        groundedness: {
                            ...groundedness({ suppress: false, forcesEscalation: true }),
                            unverifiedClaims: ['claims to have reproduced or tested'],
                            reasons: parts.slice(0, -1),
                        },
                        reasoning: parts[parts.length - 1],
                    });
                    const result = await createPipeline().generateSupportResponse('q', {
                        source: 'github',
                    });
                    expect(result.suppressed).toBe(false);
                    expect(result.groundedness.forcesEscalation).toBe(true);
                    return result.handoffReason;
                },
            },
        ],
        [
            'a draft enforced lint blocked',
            {
                finding: LINT_FINDING,
                fallback: LINT_FINDING,
                run: async (parts) => {
                    mockConfigState.draftLintMode = 'enforce';
                    mockGenerate.mockResolvedValue({
                        ...sampleGeneratedResponse,
                        text: lintBlockedDraft,
                        groundedness: groundedness({ suppress: false, forcesEscalation: false }),
                        // The linter writes the finding, so the model's text is the rest.
                        reasoning: parts.filter((part) => part !== LINT_FINDING).join(' '),
                    });
                    const result = await createPipeline().generateSupportResponse('q', {
                        source: 'github',
                    });
                    expect(result.suppressed).toBe(true);
                    expect(mockScore).not.toHaveBeenCalled();
                    return result.handoffReason;
                },
            },
        ],
        [
            'an answer the verifier scored too low to publish',
            {
                fallback: 'Independent verification found insufficient support',
                run: async (parts) => {
                    mockScore.mockResolvedValue({ ...sampleConfidence, score: 0.2 });
                    const result = await investigating(
                        'answer',
                        parts.join(' '),
                    ).generateSupportResponse('q', { source: 'github' });
                    expect(result.suppressed).toBe(true);
                    return result.handoffReason;
                },
            },
        ],
        [
            'an answer whose verifier came back degraded',
            {
                fallback: 'Independent verification was unavailable or malformed',
                run: async (parts) => {
                    mockScore.mockResolvedValue({ ...sampleConfidence, degraded: true });
                    const result = await investigating(
                        'answer',
                        parts.join(' '),
                    ).generateSupportResponse('q', { source: 'github' });
                    expect(result.suppressed).toBe(true);
                    expect(mockScore).toHaveBeenCalledTimes(1);
                    return result.handoffReason;
                },
            },
        ],
        [
            'a question the investigator routed',
            {
                fallback: 'The investigator routed the question without a usable reason',
                run: async (parts) => {
                    const result = await investigating(
                        'route',
                        parts.join(' '),
                    ).generateSupportResponse('q', { source: 'github' });
                    expect(result.suppressed).toBe(true);
                    expect(mockScore).not.toHaveBeenCalled();
                    return result.handoffReason;
                },
            },
        ],
        [
            'an investigation whose reply failed validation',
            {
                fallback: INVESTIGATION_FALLBACK,
                run: async (parts) => {
                    const failing = createPipeline({
                        investigate: async () => {
                            throw new InvalidSupportReplyError(parts.join(' '));
                        },
                    });
                    const result = await failing.generateSupportResponse('q', {
                        source: 'github',
                    });
                    expect(result.suppressed).toBe(true);
                    expect(mockScore).not.toHaveBeenCalled();
                    return result.handoffReason;
                },
            },
        ],
        [
            'an investigation that ran over budget',
            {
                fallback: INVESTIGATION_FALLBACK,
                run: async (parts) => {
                    const { InvestigationBudgetError } = await import('./support-agent.js');
                    const failing = createPipeline({
                        investigate: async () => {
                            throw new InvestigationBudgetError(parts.join(' '));
                        },
                    });
                    const result = await failing.generateSupportResponse('q', {
                        source: 'github',
                    });
                    expect(result.suppressed).toBe(true);
                    expect(mockScore).not.toHaveBeenCalled();
                    return result.handoffReason;
                },
            },
        ],
    ];

    /**
     * The parts `path` receives for `hostile`. A path with a finding puts it
     * first, as production does, which leaves the free text less room before
     * the bound; the blank-parts case stands in for every finding instead.
     */
    function partsFor(path: HandoffPath, hostile: HostileCase): string[] {
        if (hostile.blankParts) return [...hostile.blankParts, hostile.text(BOUND)];
        if (path.finding === undefined) return [hostile.text(BOUND)];
        return [path.finding, hostile.text(BOUND - path.finding.length - '; '.length)];
    }

    const PATH_CASES = HANDOFF_PATHS.flatMap(([pathLabel, path]) =>
        HOSTILE_CORPUS.map(([caseLabel, hostile]): [string, string, HandoffPath, HostileCase] => [
            pathLabel,
            caseLabel,
            path,
            hostile,
        ]),
    );

    beforeEach(() => {
        vi.resetAllMocks();
        mockSearchDocs.mockResolvedValue(sampleSearchResults);
        mockSearchCode.mockResolvedValue([]);
        mockGenerate.mockResolvedValue(sampleGeneratedResponse);
        mockScore.mockResolvedValue(sampleConfidence);
        mockFormat.mockReturnValue({ text: 'Formatted response', truncated: false });
        mockConfigState.draftLintMode = 'report';
        // Every failed investigation logs, and that noise would bury real output.
        const quiet = [
            vi.spyOn(console, 'error').mockImplementation(() => {}),
            vi.spyOn(console, 'warn').mockImplementation(() => {}),
        ];
        return () => quiet.forEach((spy) => spy.mockRestore());
    });

    it('has an oracle that tells a well-formed string from an ill-formed one', () => {
        expect(isWellFormed('😀 and text')).toBe(true);
        expect(isWellFormed('\uD83D')).toBe(false);
        expect(isWellFormed('\uDE00')).toBe(false);
        expect(isWellFormed('\uDE00\uD83D')).toBe(false);
    });

    it.each(PATH_CASES)('%s: %s', async (_path, _case, path, hostile) => {
        const parts = partsFor(path, hostile);
        // The alignment cases only mean something if the raw composition really
        // puts the named unit at the bound, so that is checked before the run.
        const raw = parts.join(path.finding === undefined ? ' ' : '; ');
        if (hostile.atBound === 'high surrogate') {
            expect(raw.charCodeAt(BOUND - 1).toString(16)).toBe('d83d');
            expect(raw.charCodeAt(BOUND).toString(16)).toBe('de00');
        }
        if (hostile.atBound === 'space') expect(raw[BOUND - 1]).toBe(' ');

        const handoffReason = await path.run(parts);

        expect(handoffReason).toEqual(expect.any(String));
        const reason = handoffReason ?? '';
        expect(isWellFormed(reason)).toBe(true);
        expect(reason).not.toContain('\u0000');
        expect(reason.length).toBeLessThanOrEqual(BOUND);
        // Neither end padded, and every part between the separators says something.
        expect(reason).toBe(reason.trim());
        for (const part of reason.split('; ')) expect(part).toMatch(/[\p{L}\p{N}]/u);
        // The finding the reason leads with, unless blank parts stand in for it.
        const finding = hostile.blankParts ? undefined : path.finding;
        if (finding !== undefined) expect(reason.startsWith(finding)).toBe(true);
        if (hostile.survivor !== null) expect(reason).toContain(hostile.survivor);
        // Nothing usable left, so the reason is that finding alone, or the path's fallback.
        else expect(reason).toBe(finding ?? path.fallback);
    });
});
