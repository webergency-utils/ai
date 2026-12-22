import { describe, it, expect } from 'vitest';
import { 
    calculateSpend, 
    SpendCalculator, 
    PricingRegistry, 
    SpendTracker 
} from '../../src/spend/index.js';
import type { UsageMetrics } from '../../src/core/types.js';

describe( 'Spend Calculator & Pricing Engine', () => 
{
    it( 'should calculate cost for standard GPT-4o usage', () => 
    {
        const usage: UsageMetrics = 
            {
                promptTokens     : 1_000,
                completionTokens : 500,
                totalTokens      : 1_500
            };

        const result = calculateSpend( 'gpt-4o', usage );

        // gpt-4o: $2.50/M input, $10.00/M output
        // input: 1000 * 2.50 / 1M = 0.0025
        // output: 500 * 10.00 / 1M = 0.0050
        // total: 0.0075
        expect( result.inputCost ).toBeCloseTo( 0.0025, 6 );
        expect( result.outputCost ).toBeCloseTo( 0.0050, 6 );
        expect( result.totalCost ).toBeCloseTo( 0.0075, 6 );
        expect( result.currency ).toBe( 'USD' );
    } );

    it( 'should apply prompt caching discounts for Claude 3.7 usage', () => 
    {
        const usage: UsageMetrics = 
            {
                promptTokens            : 400,
                completionTokens        : 100,
                totalTokens             : 500,
                cachedPromptReadTokens  : 1_600,
                cachedPromptWriteTokens : 200,
                raw : 
                    {
                        input_tokens                : 400,
                        cache_read_input_tokens     : 1_600,
                        cache_creation_input_tokens : 200
                    }
            };

        const result = calculateSpend( 'claude-3-7-sonnet-20250219', usage );

        // claude-3-7-sonnet:
        // input: $3.00/M -> 400 * 3 / 1M = 0.0012
        // output: $15.00/M -> 100 * 15 / 1M = 0.0015
        // cache read: $0.30/M -> 1600 * 0.30 / 1M = 0.00048
        // cache write: $3.75/M -> 200 * 3.75 / 1M = 0.00075
        // total: 0.0012 + 0.0015 + 0.00048 + 0.00075 = 0.00393
        expect( result.inputCost ).toBeCloseTo( 0.0012, 6 );
        expect( result.outputCost ).toBeCloseTo( 0.0015, 6 );
        expect( result.cacheReadCost ).toBeCloseTo( 0.00048, 6 );
        expect( result.cacheWriteCost ).toBeCloseTo( 0.00075, 6 );
        expect( result.totalCost ).toBeCloseTo( 0.00393, 6 );
    } );

    it( 'should handle OpenAI cached tokens embedded in promptTokens', () => 
    {
        const usage: UsageMetrics = 
            {
                promptTokens           : 2_000, // includes 1,500 cached
                completionTokens       : 500,
                totalTokens            : 2_500,
                cachedPromptReadTokens : 1_500,
                raw : 
                    {
                        prompt_tokens         : 2000,
                        prompt_tokens_details : { cached_tokens : 1500 }
                    }
            };

        const result = calculateSpend( 'gpt-4o', usage );

        // uncached: 500 * $2.50 / 1M = 0.00125
        // cached: 1500 * $1.25 / 1M = 0.001875
        // output: 500 * $10.00 / 1M = 0.005
        // total: 0.00125 + 0.001875 + 0.005 = 0.008125
        expect( result.inputCost ).toBeCloseTo( 0.00125, 6 );
        expect( result.cacheReadCost ).toBeCloseTo( 0.001875, 6 );
        expect( result.outputCost ).toBeCloseTo( 0.005, 6 );
        expect( result.totalCost ).toBeCloseTo( 0.008125, 6 );
    } );

    it( 'should support custom pricing overrides and registries', () => 
    {
        const registry = new PricingRegistry();
        registry.register( 'my-custom-model', 
            {
                inputPerMillion  : 10.00,
                outputPerMillion : 20.00
            } );

        const calc = new SpendCalculator( registry );
        const res = calc.calculate( 'my-custom-model', {
            promptTokens     : 1_000_000,
            completionTokens : 1_000_000,
            totalTokens      : 2_000_000
        } );

        expect( res.inputCost ).toBe( 10.00 );
        expect( res.outputCost ).toBe( 20.00 );
        expect( res.totalCost ).toBe( 30.00 );
    } );

    it( 'should track accumulated spend and warn when budget is crossed (R49)', () => 
    {
        const tracker = new SpendTracker( { maxBudgetUSD : 0.01 } );
        const warnings: Array<{ code: string }> = [];

        tracker.on( 'warning', ( e ) => 
        {
            warnings.push( e );
        } );

        const call1 = tracker.record( 'gpt-4o-mini', 
            {
                promptTokens     : 10_000,
                completionTokens : 5_000,
                totalTokens      : 15_000
            } );

        expect( tracker.totalSpendUSD ).toBeCloseTo( call1.totalCost, 6 );
        expect( tracker.records ).toHaveLength( 1 );

        // Crossing the cap records spend and warns — does not throw (R32/R49).
        const call2 = tracker.record( 'gpt-4o', 
            {
                promptTokens     : 100_000,
                completionTokens : 50_000,
                totalTokens      : 150_000
            } );

        expect( call2.totalCost ).toBeGreaterThan( 0 );
        expect( tracker.totalSpendUSD ).toBeGreaterThan( 0.01 );
        expect( warnings.some( ( w ) => {return w.code === 'budget_exceeded';} ) ).toBe( true );
    } );

    it( 'should manage isolated thread trackers', () => 
    {
        const tracker = new SpendTracker();
        const thread1 = tracker.getThreadTracker( 'thread-1' );
        const thread2 = tracker.getThreadTracker( 'thread-2' );

        thread1.record( 'gpt-4o', { promptTokens : 1_000, completionTokens : 500, totalTokens : 1_500 } );

        expect( thread1.totalSpendUSD ).toBeGreaterThan( 0 );
        expect( thread2.totalSpendUSD ).toBe( 0 );
    } );

    it( 'should prefer reportedCostUSD unless customPricing is provided', () =>
    {
        const usage: UsageMetrics =
            {
                promptTokens     : 10_000,
                completionTokens : 5_000,
                totalTokens      : 15_000,
                reportedCostUSD  : 0.1234
            };

        const reported = calculateSpend( 'gpt-4o', usage, undefined, { provider : 'openai' } );

        expect( reported.costSource ).toBe( 'provider' );
        expect( reported.pricingKey ).toBe( 'provider_reported' );
        expect( reported.totalCost ).toBe( 0.1234 );
        expect( reported.inputCost ).toBe( 0 );
        expect( reported.outputCost ).toBe( 0 );

        const overridden = calculateSpend(
            'gpt-4o',
            usage,
            { inputPerMillion : 10, outputPerMillion : 20 },
            { provider : 'openai' }
        );

        expect( overridden.costSource ).toBe( 'calculated' );
        expect( overridden.pricingKey ).toBe( 'custom' );
        expect( overridden.totalCost ).toBeCloseTo( 0.2, 6 );

        const negative = calculateSpend(
            'gpt-4o',
            { ...usage, reportedCostUSD : -1 },
            undefined,
            { provider : 'openai' }
        );

        expect( negative.costSource ).toBe( 'calculated' );
    } );

    it( 'should honor explicit and heuristic cache inclusivity flags (Bug 1)', () =>
    {
        const heuristicWrite = calculateSpend(
            'gpt-4o',
            {
                promptTokens            : 2_000,
                completionTokens        : 0,
                totalTokens             : 2_000,
                cachedPromptReadTokens  : 500,
                cachedPromptWriteTokens : 1_000,
                raw                     : {
                    prompt_tokens_details : {
                        cached_tokens      : 500,
                        cache_write_tokens : 1_000
                    }
                }
            },
            undefined,
            { provider : 'openai' }
        );

        // uncached: 500 * 2.50 / 1M = 0.00125
        expect( heuristicWrite.inputCost ).toBeCloseTo( 0.00125, 8 );
        expect( heuristicWrite.cacheReadCost ).toBeCloseTo( 500 * 1.25 / 1_000_000, 8 );
        expect( heuristicWrite.cacheWriteCost ).toBeCloseTo( 1_000 * 2.50 * 1.25 / 1_000_000, 8 );

        const explicitFlags = calculateSpend(
            'gpt-4o',
            {
                promptTokens                      : 1_000,
                completionTokens                  : 0,
                totalTokens                       : 1_000,
                cachedPromptReadTokens            : 800,
                cachedPromptWriteTokens           : 500,
                promptTokensInclusiveOfCacheRead  : false,
                promptTokensInclusiveOfCacheWrite : true
            },
            undefined,
            { provider : 'openai' }
        );

        // read NOT subtracted, write subtracted -> 1000 - 500 = 500
        expect( explicitFlags.inputCost ).toBeCloseTo( 500 * 2.50 / 1_000_000, 8 );

        const clamped = calculateSpend(
            'gpt-4o',
            {
                promptTokens                      : 200,
                completionTokens                  : 0,
                totalTokens                       : 200,
                cachedPromptReadTokens            : 500,
                cachedPromptWriteTokens           : 500,
                promptTokensInclusiveOfCacheRead  : true,
                promptTokensInclusiveOfCacheWrite : true
            },
            undefined,
            { provider : 'openai' }
        );

        expect( clamped.inputCost ).toBe( 0 );
    } );

    it( 'should bill Haiku 5.5 100K and GPT-6 272K tiered rates including cache writes (Bug 2)', () =>
    {
        // Cache write pushes total prompt tokens over 100,000 for Haiku 5.5
        const haikuOver = calculateSpend(
            'claude-haiku-5-5',
            {
                promptTokens            : 50_000,
                completionTokens        : 0,
                totalTokens             : 110_000,
                cachedPromptWriteTokens : 60_000,
                raw                     : {
                    cache_creation : { ephemeral_1h_input_tokens : 20_000 }
                }
            },
            undefined,
            { provider : 'anthropic' }
        );

        // Over 100K tier: input $0.50/M, write5m $0.625/M, write1h $1.00/M
        expect( haikuOver.inputCost ).toBeCloseTo( 50_000 * 0.50 / 1_000_000, 8 );
        expect( haikuOver.cacheWriteCost ).toBeCloseTo(
            ( 40_000 * 0.625 / 1_000_000 ) + ( 20_000 * 1.00 / 1_000_000 ),
            8
        );

        const gpt6Under = calculateSpend(
            'gpt-6.3-astra',
            {
                promptTokens     : 200_000,
                completionTokens : 1_000,
                totalTokens      : 201_000
            },
            undefined,
            { provider : 'openai' }
        );

        const gpt6Over = calculateSpend(
            'gpt-6.3-astra',
            {
                promptTokens     : 300_000,
                completionTokens : 1_000,
                totalTokens      : 301_000
            },
            undefined,
            { provider : 'openai' }
        );

        expect( gpt6Under.inputCost ).toBeCloseTo( 200_000 * 8.00 / 1_000_000, 8 );
        expect( gpt6Under.outputCost ).toBeCloseTo( 1_000 * 40.00 / 1_000_000, 8 );
        expect( gpt6Over.inputCost ).toBeCloseTo( 300_000 * 16.00 / 1_000_000, 8 );
        expect( gpt6Over.outputCost ).toBeCloseTo( 1_000 * 60.00 / 1_000_000, 8 );
    } );

    it( 'should apply date-gated scheduled rates for Gemini 3.6/3.8 Flash', () =>
    {
        const usage: UsageMetrics =
            {
                promptTokens     : 1_000_000,
                completionTokens : 1_000_000,
                totalTokens      : 2_000_000
            };

        const intro38 = calculateSpend( 'gemini-3.8-flash', usage, undefined, {
            provider : 'gemini',
            now      : new Date( '2026-12-22T00:00:00Z' )
        } );
        const list38 = calculateSpend( 'gemini-3.8-flash', usage, undefined, {
            provider : 'gemini',
            now      : new Date( '2027-01-05T00:00:00Z' )
        } );
        const list36 = calculateSpend( 'gemini-3.6-flash', usage, undefined, {
            provider : 'gemini',
            now      : new Date( '2027-01-01T00:00:00Z' )
        } );

        expect( intro38.inputCost ).toBeCloseTo( 0.75, 6 );
        expect( intro38.outputCost ).toBeCloseTo( 3.75, 6 );
        expect( list38.inputCost ).toBeCloseTo( 1.50, 6 );
        expect( list38.outputCost ).toBeCloseTo( 7.50, 6 );
        expect( list36.inputCost ).toBeCloseTo( 1.50, 6 );
        expect( list36.outputCost ).toBeCloseTo( 7.50, 6 );
    } );

    it( 'should bill Gemini 4 implicit cache write on/after 2027-01-12 unless off or below min tokens', () =>
    {
        const largeUsage: UsageMetrics =
            {
                promptTokens     : 10_000,
                completionTokens : 0,
                totalTokens      : 10_000
            };

        const before = calculateSpend( 'gemini-4-carbon', largeUsage, undefined, {
            provider        : 'gemini',
            promptCacheMode : 'auto',
            now             : new Date( '2027-01-11T23:59:59Z' )
        } );

        expect( before.inputCost ).toBeCloseTo( 10_000 * 4.00 / 1_000_000, 8 );
        expect( before.cacheWriteCost ).toBeUndefined();
        expect( before.gaps ).toBeUndefined();

        const afterAuto = calculateSpend( 'gemini-4-carbon', largeUsage, undefined, {
            provider        : 'gemini',
            promptCacheMode : 'auto',
            now             : new Date( '2027-01-12T00:00:00Z' )
        } );

        expect( afterAuto.inputCost ).toBe( 0 );
        expect( afterAuto.cacheWriteCost ).toBeCloseTo( 10_000 * 5.00 / 1_000_000, 8 );
        expect( afterAuto.gaps ).toContain( 'gemini_implicit_cache_write_estimated' );

        const afterOff = calculateSpend( 'gemini-4-carbon', largeUsage, undefined, {
            provider        : 'gemini',
            promptCacheMode : 'off',
            now             : new Date( '2027-01-12T00:00:00Z' )
        } );

        expect( afterOff.inputCost ).toBeCloseTo( 10_000 * 4.00 / 1_000_000, 8 );
        expect( afterOff.cacheWriteCost ).toBeUndefined();
        expect( afterOff.gaps ).toBeUndefined();

        const smallAfter = calculateSpend(
            'gemini-4-carbon',
            { promptTokens : 1_000, completionTokens : 0, totalTokens : 1_000 },
            undefined,
            {
                provider        : 'gemini',
                promptCacheMode : 'auto',
                now             : new Date( '2027-01-12T00:00:00Z' )
            }
        );

        expect( smallAfter.inputCost ).toBeCloseTo( 1_000 * 4.00 / 1_000_000, 8 );
        expect( smallAfter.cacheWriteCost ).toBeUndefined();
    } );

    it( 'should apply priced service tier multipliers and record unknown tiers as gaps', () =>
    {
        const batch = calculateSpend(
            'gemini-3.8-flash',
            { promptTokens : 1_000_000, completionTokens : 0, totalTokens : 1_000_000, serviceTier : 'BATCH' },
            undefined,
            { provider : 'gemini', now : new Date( '2027-01-05T00:00:00Z' ) }
        );

        expect( batch.inputCost ).toBeCloseTo( 0.75, 6 );
        expect( batch.gaps ).toBeUndefined();

        const ignoredStandard = calculateSpend(
            'gemini-3.8-flash',
            { promptTokens : 1_000_000, completionTokens : 0, totalTokens : 1_000_000, serviceTier : 'standard' },
            undefined,
            { provider : 'gemini', now : new Date( '2027-01-05T00:00:00Z' ), serviceTier : [ 'default' ] }
        );

        expect( ignoredStandard.inputCost ).toBeCloseTo( 1.50, 6 );
        expect( ignoredStandard.gaps ).toBeUndefined();

        const unknownTier = calculateSpend(
            'claude-sonnet-5-6',
            { promptTokens : 1_000_000, completionTokens : 0, totalTokens : 1_000_000, serviceTier : 'data_residency' },
            undefined,
            { provider : 'anthropic', serviceTier : [ 'custom_tier' ] }
        );

        expect( unknownTier.inputCost ).toBeCloseTo( 2.00 * 1.1, 6 );
        expect( unknownTier.gaps ).toEqual( [ 'unpriced_service_tier:custom_tier' ] );
    } );
} );
