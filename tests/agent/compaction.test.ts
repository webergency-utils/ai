import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    CacheAwareCompactor,
    createCacheAwareCompactor,
    estimateMessageTokens,
    PRICING_CLIFF_TOKENS,
    resolvePricingCliff
} from '../../src/agent/compaction.js';
import { Agent } from '../../src/agent/agent.js';
import type { AgentEvent } from '../../src/agent/events.js';
import type { LanguageModel } from '../../src/core/protocol.js';
import type { ChatMessage, ModelRequest, ModelResponse, ModelStreamChunk } from '../../src/core/types.js';
import { GuardrailTripwireError } from '../../src/core/error.js';

function makeMockModel(
    overrides: Partial<LanguageModel> &
    {
        generateImpl? : ( req: ModelRequest ) => Promise<ModelResponse>
        streamImpl?   : ( req: ModelRequest ) => AsyncIterable<ModelStreamChunk>
    } = {}
): LanguageModel
{
    const generate = overrides.generate ?? vi.fn( overrides.generateImpl ?? ( async (): Promise<ModelResponse> =>
    {
        return {
            role         : 'assistant',
            content      : 'ok',
            finishReason : 'stop',
            raw          : {}
        };
    } ) );
    const stream = overrides.stream ?? vi.fn( overrides.streamImpl ?? ( async function* (): AsyncIterable<ModelStreamChunk>
    {
        yield { deltaContent : 'ok', finishReason : 'stop' };
    } ) );

    return {
        provider : overrides.provider ?? 'openai',
        model    : overrides.model ?? 'gpt-4o',
        generate,
        stream
    };
}

describe( 'compaction', () =>
{
    beforeEach( () =>
    {
        vi.clearAllMocks();
    } );

    describe( 'resolvePricingCliff', () =>
    {
        it( 'resolves known 2026 pricing cliffs case-insensitively', () =>
        {
            expect( resolvePricingCliff( 'anthropic', 'claude-haiku-5-20260101' ) ).toBe( PRICING_CLIFF_TOKENS.anthropicHaiku );
            expect( resolvePricingCliff( 'Anthropic', 'HAIKU-5' ) ).toBe( 100_000 );
            expect( resolvePricingCliff( 'gemini', 'gemini-2.5-pro' ) ).toBe( PRICING_CLIFF_TOKENS.geminiPro );
            expect( resolvePricingCliff( 'GEMINI', 'models/gemini-2.5-pro-preview' ) ).toBe( 200_000 );
            expect( resolvePricingCliff( 'openai', 'gpt-6' ) ).toBe( PRICING_CLIFF_TOKENS.openaiGpt6 );
            expect( resolvePricingCliff( 'OpenAI', 'GPT-6-turbo' ) ).toBe( 272_000 );
        } );

        it( 'returns undefined for unknown provider/model pairs', () =>
        {
            expect( resolvePricingCliff( 'openai', 'gpt-4o' ) ).toBeUndefined();
            expect( resolvePricingCliff( 'openai', 'custom-gpt-6' ) ).toBeUndefined();
            expect( resolvePricingCliff( 'anthropic', 'claude-sonnet-4' ) ).toBeUndefined();
            expect( resolvePricingCliff( 'gemini', 'gemini-2.5-flash' ) ).toBeUndefined();
            expect( resolvePricingCliff( 'ollama', 'llama3' ) ).toBeUndefined();
        } );
    } );

    describe( 'estimateMessageTokens', () =>
    {
        it( 'returns 0 for an empty message list', () =>
        {
            expect( estimateMessageTokens( [] ) ).toBe( 0 );
        } );

        it( 'counts base overhead, content, reasoningContent, toolCalls, and attachments', () =>
        {
            // Arrange
            const baseOnly: ChatMessage[] =
                [
                    { role : 'user', content : 'abcdefgh' }
                ];
            const withExtras: ChatMessage[] =
                [
                    {
                        role             : 'assistant',
                        content          : 'abcd',
                        reasoningContent : '12345678',
                        toolCalls        : [ { id : 'c1', name : 'search', arguments : { q : 'hi' } } ]
                    },
                    {
                        role    : 'user',
                        content : '',
                        attachments :
                            [
                                { type : 'image', mimeType : 'image/png', data : 'short' },
                                { type : 'document', mimeType : 'text/plain', data : new Uint8Array( 2048 ) },
                                { type : 'image', mimeType : 'image/jpeg', url : 'https://example.com/a.jpg' }
                            ]
                    }
                ];
            const emptyToolCalls: ChatMessage[] =
                [
                    { role : 'assistant', content : 'hi', toolCalls : [], attachments : [] }
                ];

            // Act
            const baseTokens = estimateMessageTokens( baseOnly );
            const extraTokens = estimateMessageTokens( withExtras );
            const emptyExtrasTokens = estimateMessageTokens( emptyToolCalls );

            // Assert
            expect( baseTokens ).toBe( 4 + 2 );
            expect( extraTokens ).toBe(
                4 + 1 + 2 + Math.ceil( JSON.stringify( withExtras[ 0 ]!.toolCalls ).length / 4 )
                + 4 + 0 + 256 + 512 + 256
            );
            expect( emptyExtrasTokens ).toBe( 4 + 1 );
        } );
    } );

    describe( 'CacheAwareCompactor', () =>
    {
        it( 'returns original messages unchanged when no limit applies', async () =>
        {
            // Arrange
            const compactor = createCacheAwareCompactor();
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'user', content : 'hello' }
                ];

            // Act
            const result = await compactor.compact( messages, { provider : 'openai', model : 'gpt-4o' } );

            // Assert
            expect( result.compacted ).toBe( false );
            expect( result.messages ).toBe( messages );
            expect( result.estimatedTokensAfter ).toBe( result.estimatedTokensBefore );
            expect( result.preservedPrefixCount ).toBe( 1 );
        } );

        it( 'returns original messages unchanged when under trigger limit', async () =>
        {
            // Arrange
            const compactor = new CacheAwareCompactor( { maxTokens : 500 } );
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'System prompt' },
                    { role : 'user', content : 'Short question' }
                ];

            // Act
            const result = await compactor.compact( messages );

            // Assert
            expect( result.compacted ).toBe( false );
            expect( result.messages ).toBe( messages );
        } );

        it( 'preserves prefix byte-for-byte and places summary strictly after prefix', async () =>
        {
            // Arrange
            const prefixMsg: ChatMessage = { role : 'system', content : 'Pinned system prompt for caching.' };
            const messages: ChatMessage[] =
                [
                    prefixMsg,
                    { role : 'user', content : 'A'.repeat( 200 ) },
                    { role : 'assistant', content : 'B'.repeat( 200 ) },
                    { role : 'user', content : 'C'.repeat( 200 ) },
                    { role : 'assistant', content : 'D'.repeat( 200 ) },
                    { role : 'user', content : 'recent 1' },
                    { role : 'assistant', content : 'recent 2' },
                    { role : 'user', content : 'recent 3' },
                    { role : 'assistant', content : 'recent 4' }
                ];
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 100,
                    targetTokens        : 70,
                    preservePrefixCount : 1,
                    preserveRecentCount : 4
                } );

            // Act
            const result = await compactor.compact( messages );

            // Assert
            expect( result.compacted ).toBe( true );
            expect( result.preservedPrefixCount ).toBe( 1 );
            expect( result.messages[ 0 ] ).toBe( prefixMsg );
            expect( result.messages[ 1 ]!.role ).toBe( 'user' );
            expect( result.messages[ 1 ]!.content ).toMatch( /^\[Compacted conversation summary\]\n/ );
            expect( result.messages.slice( 2 ) ).toEqual( messages.slice( 5 ) );
            expect( result.estimatedTokensAfter ).toBeLessThan( result.estimatedTokensBefore );
        } );

        it( 'walks backward so assistant toolCalls are never split from matching tool responses', async () =>
        {
            // Arrange
            const toolCallMsg: ChatMessage =
                {
                    role    : 'assistant',
                    content : '',
                    toolCalls :
                        [
                            { id : 't1', name : 'fetch_a', arguments : {} },
                            { id : 't2', name : 'fetch_b', arguments : {} }
                        ]
                };
            const toolRes1: ChatMessage = { role : 'tool', toolCallId : 't1', name : 'fetch_a', content : 'res a' };
            const toolRes2: ChatMessage = { role : 'tool', toolCallId : 't2', name : 'fetch_b', content : 'res b' };
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'system' },
                    { role : 'user', content : 'early 1 ' + 'x'.repeat( 120 ) },
                    { role : 'assistant', content : 'early 2 ' + 'y'.repeat( 120 ) },
                    toolCallMsg,
                    toolRes1,
                    toolRes2,
                    { role : 'assistant', content : 'final answer' },
                    { role : 'user', content : 'follow-up' }
                ];
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 60,
                    preservePrefixCount : 1,
                    preserveRecentCount : 3
                } );

            // Act
            const result = await compactor.compact( messages );

            // Assert
            expect( result.compacted ).toBe( true );
            const recentPart = result.messages.slice( 2 );

            expect( recentPart[ 0 ] ).toBe( toolCallMsg );
            expect( recentPart[ 1 ] ).toBe( toolRes1 );
            expect( recentPart[ 2 ] ).toBe( toolRes2 );
            expect( recentPart[ 3 ] ).toEqual( messages[ 6 ] );
            expect( recentPart[ 4 ] ).toEqual( messages[ 7 ] );
        } );

        it( 'returns compacted: false when middle is empty (including after tool walk-back)', async () =>
        {
            // Arrange
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'assistant', content : '', toolCalls : [ { id : 't1', name : 'op', arguments : {} } ] },
                    { role : 'tool', toolCallId : 't1', name : 'op', content : 'x'.repeat( 400 ) },
                    { role : 'assistant', content : 'done' }
                ];
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 20,
                    preservePrefixCount : 1,
                    preserveRecentCount : 2
                } );

            // Act
            const result = await compactor.compact( messages );

            // Assert
            expect( result.compacted ).toBe( false );
            expect( result.messages ).toBe( messages );
        } );

        it( 'auto-triggers at 90% of pricing cliff unless maxTokens is lower or disabled', async () =>
        {
            // Arrange
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'user', content : 'drop me' },
                    { role : 'assistant', content : 'r1' },
                    { role : 'user', content : 'r2' },
                    { role : 'assistant', content : 'r3' },
                    { role : 'user', content : 'r4' }
                ];

            const haikuEstimator = vi.fn( ( msgs: ChatMessage[] ) => {return msgs === messages ? 90_001 : 500;} );
            const haikuCompactor = createCacheAwareCompactor( { tokenEstimator : haikuEstimator } );

            const geminiAtThreshold = createCacheAwareCompactor(
                {
                    tokenEstimator : ( msgs ) => {return msgs === messages ? 180_000 : 500;}
                } );
            const geminiOverThreshold = createCacheAwareCompactor(
                {
                    tokenEstimator : ( msgs ) => {return msgs === messages ? 180_001 : 500;}
                } );
            const gpt6OverThreshold = createCacheAwareCompactor(
                {
                    tokenEstimator : ( msgs ) => {return msgs === messages ? 244_801 : 500;}
                } );
            const disabledCliff = createCacheAwareCompactor(
                {
                    respectPricingCliff : false,
                    tokenEstimator      : () => {return 250_000;}
                } );
            const lowerMax = createCacheAwareCompactor(
                {
                    maxTokens      : 50,
                    tokenEstimator : ( msgs ) => {return msgs === messages ? 100 : 10;}
                } );
            const higherMax = createCacheAwareCompactor(
                {
                    maxTokens      : 500_000,
                    tokenEstimator : ( msgs ) => {return msgs === messages ? 95_000 : 500;}
                } );

            // Act & Assert
            expect( ( await haikuCompactor.compact( messages, { provider : 'anthropic', model : 'claude-haiku-5' } ) ).compacted ).toBe( true );
            expect( ( await geminiAtThreshold.compact( messages, { provider : 'gemini', model : 'gemini-2.5-pro' } ) ).compacted ).toBe( false );
            expect( ( await geminiOverThreshold.compact( messages, { provider : 'gemini', model : 'gemini-2.5-pro' } ) ).compacted ).toBe( true );
            expect( ( await gpt6OverThreshold.compact( messages, { provider : 'openai', model : 'gpt-6' } ) ).compacted ).toBe( true );
            expect( ( await disabledCliff.compact( messages, { provider : 'anthropic', model : 'claude-haiku-5' } ) ).compacted ).toBe( false );
            expect( ( await lowerMax.compact( messages, { provider : 'anthropic', model : 'claude-haiku-5' } ) ).compacted ).toBe( true );
            expect( ( await higherMax.compact( messages, { provider : 'anthropic', model : 'claude-haiku-5' } ) ).compacted ).toBe( true );
        } );

        it( 'supports custom function summarizer with AbortSignal', async () =>
        {
            // Arrange
            const controller = new AbortController();
            const summarizer = vi.fn( ( dropped: ChatMessage[], signal?: AbortSignal ) =>
            {
                expect( signal ).toBe( controller.signal );

                return `Summarized ${dropped.length} messages.`;
            } );
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'user', content : 'm1 ' + 'x'.repeat( 100 ) },
                    { role : 'assistant', content : 'm2 ' + 'y'.repeat( 100 ) },
                    { role : 'user', content : 'r1' }
                ];
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 30,
                    preservePrefixCount : 1,
                    preserveRecentCount : 1,
                    summarizer
                } );

            // Act
            const result = await compactor.compact( messages, { signal : controller.signal } );

            // Assert
            expect( result.compacted ).toBe( true );
            expect( summarizer ).toHaveBeenCalledTimes( 1 );
            expect( result.messages[ 1 ]!.content ).toBe( '[Compacted conversation summary]\nSummarized 2 messages.' );
        } );

        it( 'supports LanguageModel summarizer and formats named and tool-call messages', async () =>
        {
            // Arrange
            const controller = new AbortController();
            const summarizerModel = makeMockModel(
                {
                    generateImpl : async () =>
                    {
                        return {
                            role         : 'assistant',
                            content      : '  Compact model summary.  ',
                            finishReason : 'stop',
                            raw          : {}
                        };
                    }
                } );
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'user', name : 'alice', content : 'Find weather data ' + 'a'.repeat( 120 ) },
                    { role : 'assistant', content : '', toolCalls : [ { id : 'c1', name : 'weather', arguments : {} } ] },
                    { role : 'user', content : '   ' },
                    { role : 'assistant', content : 'recent' }
                ];
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 20,
                    preservePrefixCount : 1,
                    preserveRecentCount : 1,
                    summarizer          : summarizerModel
                } );

            // Act
            const result = await compactor.compact( messages, { signal : controller.signal } );

            // Assert
            expect( result.compacted ).toBe( true );
            expect( result.messages[ 1 ]!.content ).toBe( '[Compacted conversation summary]\nCompact model summary.' );
            expect( summarizerModel.generate ).toHaveBeenCalledTimes( 1 );
            const req = vi.mocked( summarizerModel.generate ).mock.calls[ 0 ]![ 0 ];

            expect( req.signal ).toBe( controller.signal );
            expect( req.systemPrompt ).toBeDefined();
            expect( req.messages[ 0 ]!.content ).toContain( 'user(alice): Find weather data' );
            expect( req.messages[ 0 ]!.content ).toContain( 'assistant: [tool_calls: weather]' );
        } );

        it( 'builds deterministic extractive fallback with truncation, tool calls, empty fallback, and target budget cap', async () =>
        {
            // Arrange
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 40,
                    targetTokens        : 10,
                    preservePrefixCount : 0,
                    preserveRecentCount : 1
                } );
            const richMessages: ChatMessage[] =
                [
                    { role : 'user', name : 'bob', content : 'long '.repeat( 40 ) },
                    { role : 'assistant', content : '', toolCalls : [ { id : 'c1', name : 'lookup', arguments : {} } ] },
                    { role : 'user', content : '   ' },
                    { role : 'user', content : 'another message that exceeds the tight budget cap' },
                    { role : 'assistant', content : 'latest' }
                ];
            const emptyDropped: ChatMessage[] =
                [
                    { role : 'user', content : '   ' },
                    { role : 'assistant', content : '' },
                    { role : 'user', content : 'x'.repeat( 200 ) }
                ];

            // Act
            const richResult = await compactor.compact( richMessages );
            const emptyResult = await compactor.compact( emptyDropped );

            // Assert
            expect( richResult.compacted ).toBe( true );
            expect( richResult.preservedPrefixCount ).toBe( 0 );
            expect( richResult.messages[ 0 ]!.content ).toContain( '- user(bob): long ' );
            expect( richResult.messages[ 0 ]!.content ).toContain( '...' );
            expect( richResult.messages[ 0 ]!.content ).toContain( 'more message(s) omitted' );
            expect( emptyResult.compacted ).toBe( true );
            expect( emptyResult.messages[ 0 ]!.content ).toBe( '[Compacted conversation summary]\n2 earlier message(s) omitted.' );
        } );

        it( 'includes tool-call lines in extractive fallback when budget allows', async () =>
        {
            // Arrange
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 100,
                    targetTokens        : 200,
                    preservePrefixCount : 1,
                    preserveRecentCount : 1
                } );
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'sys' },
                    { role : 'assistant', content : '', toolCalls : [ { id : 'c1', name : 'calc', arguments : { x : 'a'.repeat( 500 ) } } ] },
                    { role : 'assistant', content : 'done' }
                ];

            // Act
            const result = await compactor.compact( messages );

            // Assert
            expect( result.compacted ).toBe( true );
            expect( result.messages[ 1 ]!.content ).toContain( '- assistant: [tool_calls: calc]' );
        } );
    } );

    describe( 'Agent integration', () =>
    {
        it( 'emits agent:compact before calling model and passes compacted messages', async () =>
        {
            // Arrange
            const seenMessages: ChatMessage[][] = [];
            const model = makeMockModel(
                {
                    provider   : 'openai',
                    model      : 'gpt-4o',
                    streamImpl : async function* ( req: ModelRequest ): AsyncIterable<ModelStreamChunk>
                    {
                        seenMessages.push( [ ...req.messages ] );
                        yield { deltaContent : 'done', finishReason : 'stop' };
                    }
                } );
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 30,
                    preservePrefixCount : 1,
                    preserveRecentCount : 1,
                    summarizer          : () => {return 'short summary';}
                } );
            const agent = new Agent( { model, compactor } );
            const initialMessages: ChatMessage[] =
                [
                    { role : 'system', content : 'pinned' },
                    { role : 'user', content : 'old message '.repeat( 30 ) },
                    { role : 'assistant', content : 'old reply '.repeat( 30 ) },
                    { role : 'user', content : 'latest question' }
                ];

            // Act
            const events: AgentEvent[] = [];

            for await ( const event of agent.runStream( initialMessages ) )
            {
                events.push( event );
            }

            // Assert
            const compactEvent = events.find( ( e ) => {return e.type === 'agent:compact';} );

            expect( compactEvent ).toBeDefined();
            expect( compactEvent ).toMatchObject(
                {
                    type                 : 'agent:compact',
                    step                 : 0,
                    originalMessages     : 4,
                    compactedMessages    : 3,
                    preservedPrefixCount : 1
                } );
            expect( seenMessages[ 0 ] ).toHaveLength( 3 );
            expect( seenMessages[ 0 ]![ 0 ] ).toEqual( initialMessages[ 0 ] );
            expect( seenMessages[ 0 ]![ 1 ]!.content ).toBe( '[Compacted conversation summary]\nshort summary' );
            expect( seenMessages[ 0 ]![ 2 ] ).toEqual( initialMessages[ 3 ] );
        } );

        it( 'does not emit agent:compact when compactor is a no-op', async () =>
        {
            // Arrange
            const model = makeMockModel();
            const compactor = createCacheAwareCompactor( { maxTokens : 10_000 } );
            const agent = new Agent( { model, compactor } );

            // Act
            const events: AgentEvent[] = [];

            for await ( const event of agent.runStream( 'hello' ) )
            {
                events.push( event );
            }

            // Assert
            expect( events.some( ( e ) => {return e.type === 'agent:compact';} ) ).toBe( false );
        } );

        it( 'bounds safeLength after compaction when an output guardrail trips', async () =>
        {
            // Arrange
            const model = makeMockModel();
            const compactor = createCacheAwareCompactor(
                {
                    maxTokens           : 20,
                    preservePrefixCount : 1,
                    preserveRecentCount : 1,
                    summarizer          : () => {return 'summary';}
                } );
            const agent = new Agent(
                {
                    model,
                    compactor,
                    guardrails :
                        {
                            output : [ () => {return { allow : false, reason : 'blocked output' };} ]
                        }
                } );
            const messages: ChatMessage[] =
                [
                    { role : 'system', content : 'pinned' },
                    { role : 'user', content : 'a'.repeat( 120 ) },
                    { role : 'assistant', content : 'b'.repeat( 120 ) },
                    { role : 'user', content : 'c'.repeat( 120 ) },
                    { role : 'assistant', content : 'd'.repeat( 120 ) },
                    { role : 'user', content : 'final' }
                ];

            // Act & Assert
            await expect( agent.run( messages ) ).rejects.toBeInstanceOf( GuardrailTripwireError );
        } );
    } );
} );
