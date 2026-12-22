import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CircuitBreaker } from '../../src/providers/circuit-breaker.js';
import {
    RouterModel,
    createFallbackModel,
    createRoutedModel
} from '../../src/providers/router.js';
import type { LanguageModel } from '../../src/core/protocol.js';
import type { DecisionModel } from '../../src/core/decision.js';
import type { ModelCapabilities, ModelRequest, ModelResponse, ModelStreamChunk } from '../../src/core/types.js';
import {
    CancelledError,
    CapabilityError,
    InvalidInputError,
    ProviderError,
    QuotaExceededError,
    RateLimitError,
    TimeoutError
} from '../../src/core/error.js';
import type { WarningEvent } from '../../src/core/warning.js';

function makeResponse( content: string, model: string = 'mock-model' ): ModelResponse
{
    return {
        content,
        role         : 'assistant',
        model,
        finishReason : 'stop',
        raw          : {}
    };
}

function makeMockModel(
    provider: string,
    model: string,
    overrides: Partial<LanguageModel> & { capabilities? : ModelCapabilities } = {}
): LanguageModel
{
    return {
        provider,
        model,
        capabilities : overrides.capabilities,
        generate     : overrides.generate ?? vi.fn( async () => {return makeResponse( `from:${provider}:${model}`, model );} ),
        stream       : overrides.stream ?? vi.fn( async function* ()
        {
            yield { deltaContent : `chunk:${provider}` };
        } )
    };
}

const REQ: ModelRequest = { messages : [ { role : 'user', content : 'hello' } ] };

describe( 'CircuitBreaker', () =>
{
    it( 'transitions closed -> open -> half_open -> closed', () =>
    {
        // Arrange
        let now = 1_000;
        const breaker = new CircuitBreaker( {
            failureThreshold         : 2,
            resetTimeoutMs           : 5_000,
            halfOpenSuccessThreshold : 2,
            now                      : () => {return now;}
        } );

        // Assert initial closed state
        expect( breaker.state ).toBe( 'closed' );
        expect( breaker.canAttempt() ).toBe( true );
        expect( breaker.failureCount ).toBe( 0 );
        expect( breaker.openedAt ).toBeUndefined();

        // First failure keeps closed; success resets failureCount
        breaker.recordFailure();
        expect( breaker.state ).toBe( 'closed' );
        expect( breaker.failureCount ).toBe( 1 );

        breaker.recordSuccess();
        expect( breaker.failureCount ).toBe( 0 );

        // Two consecutive failures open the breaker
        breaker.recordFailure();
        breaker.recordFailure();
        expect( breaker.state ).toBe( 'open' );
        expect( breaker.openedAt ).toBe( 1_000 );
        expect( breaker.canAttempt() ).toBe( false );

        // Still open before timeout
        now = 5_999;
        expect( breaker.canAttempt() ).toBe( false );
        expect( breaker.state ).toBe( 'open' );

        // Transitions to half_open at resetTimeoutMs
        now = 6_000;
        expect( breaker.canAttempt() ).toBe( true );
        expect( breaker.state ).toBe( 'half_open' );

        // Needs 2 successes to close
        breaker.recordSuccess();
        expect( breaker.state ).toBe( 'half_open' );

        breaker.recordSuccess();
        expect( breaker.state ).toBe( 'closed' );
        expect( breaker.failureCount ).toBe( 0 );
        expect( breaker.openedAt ).toBeUndefined();
    } );

    it( 're-opens immediately on failure in half_open and supports reset()', () =>
    {
        // Arrange
        let now = 100;
        const breaker = new CircuitBreaker( {
            failureThreshold : 1,
            resetTimeoutMs   : 1_000,
            now              : () => {return now;}
        } );

        // Act - trip and wait for half_open
        breaker.recordFailure();
        expect( breaker.state ).toBe( 'open' );

        now = 1_100;
        expect( breaker.state ).toBe( 'half_open' );

        // Failure in half_open re-opens immediately with fresh timestamp
        breaker.recordFailure();
        expect( breaker.state ).toBe( 'open' );
        expect( breaker.openedAt ).toBe( 1_100 );

        // Manual reset closes immediately
        breaker.reset();
        expect( breaker.state ).toBe( 'closed' );
        expect( breaker.failureCount ).toBe( 0 );
        expect( breaker.openedAt ).toBeUndefined();
    } );
} );

describe( 'RouterModel', () =>
{
    beforeEach( () =>
    {
        vi.clearAllMocks();
    } );

    it( 'rejects empty target list', () =>
    {
        expect( () => {return new RouterModel( { targets : [] } );} ).toThrow( InvalidInputError );
    } );

    it( 'computes conservative intersection of capabilities and disambiguates duplicate IDs', () =>
    {
        // Arrange
        const m1 = makeMockModel( 'openai', 'gpt-4o', {
            capabilities :
                {
                    structuredOutput    : true,
                    embeddings          : true,
                    reasoningContent    : true,
                    promptCacheControl  : true,
                    requestCacheControl : true,
                    reasoningEffort     : true,
                    multimodal          : { image : true, audio : true, video : false, document : true }
                }
        } );
        const m2 = makeMockModel( 'openai', 'gpt-4o', {
            capabilities :
                {
                    structuredOutput    : true,
                    embeddings          : false,
                    reasoningContent    : false,
                    promptCacheControl  : true,
                    requestCacheControl : false,
                    reasoningEffort     : true,
                    multimodal          : { image : true, audio : false, video : false, document : true }
                }
        } );
        const m3 = makeMockModel( 'custom', 'bare' );

        // Act
        const router = createFallbackModel( [ m1, m2 ] );
        const bareRouter = createFallbackModel( [ m1, m3 ] );

        // Assert
        expect( router.provider ).toBe( 'router' );
        expect( router.model ).toBe( 'gpt-4o' );
        expect( router.targetIds ).toEqual( [ 'openai:gpt-4o', 'openai:gpt-4o#1' ] );
        expect( router.capabilities ).toEqual( {
            structuredOutput    : true,
            embeddings          : false,
            reasoningContent    : false,
            promptCacheControl  : true,
            requestCacheControl : false,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : false, video : false, document : true }
        } );
        expect( bareRouter.capabilities.structuredOutput ).toBe( false );
    } );

    it( 'fails over on retryable provider errors and emits warning', async () =>
    {
        // Arrange
        const warnings: WarningEvent[] = [];
        const errors =
            [
                new RateLimitError( 'p1', 'rate limited' ),
                new QuotaExceededError( 'p2', 'quota hit' ),
                new TimeoutError( 'timed out', 'total', 1_000 ),
                new ProviderError( 'p4', 'conflict', 409 ),
                new ProviderError( 'p5', 'server error', 503 ),
                new ProviderError( 'p6', 'timeout', 408 ),
                new ProviderError( 'p7', 'flex', 498 )
            ];
        const failingTargets = errors.map( ( err, i ) =>
        {
            return {
                id    : `t${i}`,
                model : makeMockModel( `p${i}`, 'm', {
                    generate : vi.fn( async () => {throw err;} )
                } )
            };
        } );
        const finalTarget = {
            id    : 'final',
            model : makeMockModel( 'ok', 'm' )
        };
        const router = createRoutedModel( {
            targets   : [ ...failingTargets, finalTarget ],
            onWarning : ( e ) => {warnings.push( e );}
        } );

        // Act
        const res = await router.generate( REQ );

        // Assert
        expect( res.content ).toBe( 'from:ok:m' );
        expect( warnings ).toHaveLength( errors.length );
        expect( warnings[0].code ).toBe( 'router_failover' );
    } );

    it( 'rethrows last error when all healthy targets fail', async () =>
    {
        // Arrange
        const lastErr = new ProviderError( 'b', 'boom', 502 );
        const a = makeMockModel( 'a', 'm', { generate : vi.fn( async () => {throw new ProviderError( 'a', 'down', 500 );} ) } );
        const b = makeMockModel( 'b', 'm', { generate : vi.fn( async () => {throw lastErr;} ) } );
        const router = createFallbackModel( [ a, b ], { circuitBreaker : false } );

        // Act & Assert
        await expect( router.generate( REQ ) ).rejects.toBe( lastErr );
        expect( router.getCircuitState( 'a:m' ) ).toBeUndefined();
    } );

    it( 'never fails over on CancelledError, InvalidInputError, CapabilityError, non-retryable 4xx, or plain Error', async () =>
    {
        // Arrange
        const nonFailover =
            [
                new CancelledError( 'aborted' ),
                new InvalidInputError( 'bad input' ),
                new CapabilityError( 'p1', 'structuredOutput' ),
                new ProviderError( 'p1', 'bad request', 400 ),
                new Error( 'unexpected bug' )
            ];

        for( const err of nonFailover )
        {
            const primary = makeMockModel( 'p1', 'm', { generate : vi.fn( async () => {throw err;} ) } );
            const backup = makeMockModel( 'p2', 'm' );
            const router = createFallbackModel( [ primary, backup ] );

            // Act & Assert
            await expect( router.generate( REQ ) ).rejects.toBe( err );
            expect( backup.generate ).not.toHaveBeenCalled();
            expect( router.getCircuitState( 'p1:m' ) ).toBe( 'closed' );
        }
    } );

    it( 'skips open circuit breakers and throws 503 when all targets are open', async () =>
    {
        // Arrange
        let now = 0;
        const primary = makeMockModel( 'p1', 'm', {
            generate : vi.fn( async () => {throw new ProviderError( 'p1', 'down', 500 );} )
        } );
        const backup = makeMockModel( 'p2', 'm', {
            generate : vi.fn( async () => {throw new ProviderError( 'p2', 'down', 503 );} )
        } );
        const router = createRoutedModel( {
            targets        : [ { id : 'primary', model : primary }, { id : 'backup', model : backup } ],
            circuitBreaker : { failureThreshold : 1, resetTimeoutMs : 10_000 },
            now            : () => {return now;}
        } );

        // Act - first call trips both breakers
        await expect( router.generate( REQ ) ).rejects.toThrow( 'down' );
        expect( router.getCircuitState( 'primary' ) ).toBe( 'open' );
        expect( router.getCircuitState( 'backup' ) ).toBe( 'open' );

        // Second call throws 503 listing open targets
        await expect( router.generate( REQ ) ).rejects.toMatchObject( {
            statusCode : 503,
            message    : expect.stringContaining( 'primary, backup' )
        } );

        // After timeout, breakers half-open and can be attempted again
        now = 10_000;
        vi.mocked( primary.generate ).mockResolvedValueOnce( makeResponse( 'recovered' ) );
        const recovered = await router.generate( REQ );

        // Assert
        expect( recovered.content ).toBe( 'recovered' );
        expect( router.getCircuitState( 'primary' ) ).toBe( 'closed' );
    } );

    it( 'routes using sticky keys with TTL expiration and supports custom stickyKey', async () =>
    {
        // Arrange
        let now = 0;
        const a = makeMockModel( 'a', 'm' );
        const b = makeMockModel( 'b', 'm' );
        const router = createRoutedModel( {
            targets     : [ { id : 'a', model : a }, { id : 'b', model : b } ],
            stickyTtlMs : 5_000,
            now         : () => {return now;}
        } );

        // Fail first target once to stick key 'sess-1' to 'b'
        vi.mocked( a.generate ).mockRejectedValueOnce( new RateLimitError( 'a' ) );
        const first = await router.generate( { messages : REQ.messages, promptCacheKey : 'sess-1' } );
        expect( first.content ).toBe( 'from:b:m' );

        // Within TTL, routes directly to 'b' via promptCache.key too
        now = 2_000;
        const second = await router.generate( { messages : REQ.messages, promptCache : { key : 'sess-1' } } );
        expect( second.content ).toBe( 'from:b:m' );
        expect( a.generate ).toHaveBeenCalledTimes( 1 );

        // After TTL (refreshed at t=2_000 + 5_000 = 7_000), falls back to primary 'a'
        now = 7_000;
        const third = await router.generate( { messages : REQ.messages, promptCacheKey : 'sess-1' } );
        expect( third.content ).toBe( 'from:a:m' );

        // String promptCache returns undefined sticky key cleanly
        await router.generate( { messages : REQ.messages, promptCache : 'auto' } );
    } );

    it( 'uses decisionRouter to promote target, handles failures, and propagates cancellation', async () =>
    {
        // Arrange
        const warnings: WarningEvent[] = [];
        const decide = vi.fn( async () =>
        {
            return {
                answers    : { route : { type : 'choice', value : 'fast', probabilities : { fast : 1, smart : 0 }, confidence : 1 } },
                calibrated : true,
                model      : 'jev',
                raw        : {}
            };
        } );
        const decisionModel: DecisionModel = { provider : 'jev', model : 'jev-1', decide : decide as unknown as DecisionModel['decide'] };
        const smart = makeMockModel( 'smart', 'm' );
        const fast = makeMockModel( 'fast', 'm' );
        const router = createRoutedModel( {
            targets        : [ { id : 'smart', model : smart }, { id : 'fast', model : fast } ],
            decisionRouter : {
                model        : decisionModel,
                routes       : { fast : 'fast', smart : 'smart' },
                instructions : 'pick model'
            }
        } );
        const unsubscribe = router.onWarning( ( e ) => {warnings.push( e );} );

        // Act - routes to fast
        const res = await router.generate( { systemPrompt : 'sys', messages : REQ.messages } );
        expect( res.content ).toBe( 'from:fast:m' );
        expect( decide ).toHaveBeenCalledWith( expect.objectContaining( {
            input : 'system: sys\nuser: hello'
        } ) );

        // Decision failure emits warning and falls back to default order
        decide.mockRejectedValueOnce( new Error( 'decision down' ) );
        const fallback = await router.generate( REQ );
        expect( fallback.content ).toBe( 'from:smart:m' );
        expect( warnings ).toHaveLength( 1 );
        expect( warnings[0].code ).toBe( 'router_decision_failed' );

        // Unsubscribe works
        unsubscribe();
        decide.mockRejectedValueOnce( new Error( 'decision down 2' ) );
        await router.generate( REQ );
        expect( warnings ).toHaveLength( 1 );

        // CancelledError from decision router rethrows immediately
        const cancelErr = new CancelledError( 'stop' );
        decide.mockRejectedValueOnce( cancelErr );
        await expect( router.generate( REQ ) ).rejects.toBe( cancelErr );

        // Empty routes skips decision model call
        const emptyRouteRouter = createRoutedModel( {
            targets        : [ { id : 'smart', model : smart } ],
            decisionRouter : { model : decisionModel, routes : {} }
        } );
        decide.mockClear();
        await emptyRouteRouter.generate( REQ );
        expect( decide ).not.toHaveBeenCalled();
    } );

    it( 'streams with pre-chunk failover and never fails over after a chunk is yielded', async () =>
    {
        // Arrange
        const warnings: WarningEvent[] = [];
        const preFail = makeMockModel( 'p1', 'm', {
            stream : () =>
            {
                return {
                    [Symbol.asyncIterator] : () =>
                    {
                        return {
                            next : async () => {throw new ProviderError( 'p1', 'boom', 500 );}
                        };
                    }
                };
            }
        } );
        const ok = makeMockModel( 'p2', 'm', {
            stream : async function* ()
            {
                yield { deltaContent : 'hello ' };
                yield { deltaContent : 'world' };
            }
        } );
        const router = createFallbackModel( [ preFail, ok ], {
            onWarning : ( e ) => {warnings.push( e );}
        } );

        // Act - pre-chunk error fails over to p2
        const chunks: ModelStreamChunk[] = [];

        for await ( const chunk of router.stream( REQ ) )
        {
            chunks.push( chunk );
        }

        // Assert
        expect( chunks.map( ( c ) => {return c.deltaContent;} ).join( '' ) ).toBe( 'hello world' );
        expect( warnings ).toHaveLength( 1 );

        // Mid-stream failure after chunk must NOT fail over
        const midErr = new ProviderError( 'p1', 'stream reset', 500 );
        const midFail = makeMockModel( 'p1', 'm', {
            stream : async function* ()
            {
                yield { deltaContent : 'partial' };
                throw midErr;
            }
        } );
        const backup = makeMockModel( 'p2', 'm' );
        const midRouter = createFallbackModel( [ midFail, backup ] );
        const seen: string[] = [];

        await expect( async () =>
        {
            for await ( const chunk of midRouter.stream( REQ ) )
            {
                seen.push( chunk.deltaContent );
            }
        } ).rejects.toBe( midErr );
        expect( seen ).toEqual( [ 'partial' ] );
        expect( backup.stream ).not.toHaveBeenCalled();

        // Non-failover pre-chunk error must NOT fail over
        const abortErr = new CancelledError( 'cancelled' );
        const abortModel = makeMockModel( 'p1', 'm', {
            stream : () =>
            {
                return {
                    [Symbol.asyncIterator] : () =>
                    {
                        return {
                            next : async () => {throw abortErr;}
                        };
                    }
                };
            }
        } );
        const abortRouter = createFallbackModel( [ abortModel, backup ] );

        await expect( async () =>
        {
            for await ( const _chunk of abortRouter.stream( REQ ) )
            {
                // no-op
            }
        } ).rejects.toBe( abortErr );
        expect( backup.stream ).not.toHaveBeenCalled();

        // All failing targets rethrow lastError
        const streamErr = new RateLimitError( 'all' );
        const allFail = makeMockModel( 'p1', 'm', {
            stream : () =>
            {
                return {
                    [Symbol.asyncIterator] : () =>
                    {
                        return {
                            next : async () => {throw streamErr;}
                        };
                    }
                };
            }
        } );
        const allFailRouter = createFallbackModel( [ allFail ], { circuitBreaker : false } );

        await expect( async () =>
        {
            for await ( const _chunk of allFailRouter.stream( REQ ) )
            {
                // no-op
            }
        } ).rejects.toBe( streamErr );
    } );
} );
