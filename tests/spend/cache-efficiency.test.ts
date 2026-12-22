import { describe, it, expect } from 'vitest';
import {
    analyzeCacheEfficiency,
    formatCacheEfficiencyReport,
    SpendCalculator,
    SpendTracker
} from '../../src/spend/index.js';
import type { SpendDetails } from '../../src/spend/calculator.js';

describe( 'FinOps cache-efficiency analyzer', () =>
{
    it( 'returns a clean zero report for empty records and zero-token calls', () =>
    {
        const empty = analyzeCacheEfficiency( [] );

        expect( empty.totalCalls ).toBe( 0 );
        expect( empty.overallCacheHitRate ).toBe( 0 );
        expect( empty.netCacheSavingsUSD ).toBe( 0 );
        expect( empty.estimatedPotentialSavingsUSD ).toBe( 0 );
        expect( empty.byModel ).toEqual( [] );
        expect( empty.recommendations ).toEqual( [] );

        const formatted = formatCacheEfficiencyReport( empty );

        expect( formatted ).toContain( 'Cache Efficiency Report' );
        expect( formatted ).toContain( 'Calls: 0' );

        const zeroCall: SpendDetails = {
            model      : 'gpt-4o',
            provider   : 'openai',
            inputCost  : 0,
            outputCost : 0,
            totalCost  : 0,
            currency   : 'USD',
            usage      : { promptTokens : 0, completionTokens : 0, totalTokens : 0 }
        };
        const zeroReport = analyzeCacheEfficiency( [ zeroCall ] );

        expect( zeroReport.byModel[0].cacheHitRate ).toBe( 0 );
        expect( zeroReport.byModel[0].reuseRatio ).toBe( 0 );
        expect( Number.isFinite( zeroReport.netCacheSavingsUSD ) ).toBe( true );
    } );

    it( 'flags Gemini 4 post-2027-01-12 one-shot implicit cache writes with disable_implicit_cache', () =>
    {
        const tracker = new SpendTracker();
        const afterEffective = new Date( '2027-02-01T00:00:00Z' );

        tracker.record(
            'gemini-4-carbon',
            { promptTokens : 20_000, completionTokens : 500, totalTokens : 20_500 },
            { provider : 'gemini', now : afterEffective }
        );

        const report = tracker.analyzeCacheEfficiency( { now : afterEffective } );
        const model = report.byModel[0];
        const rec = report.recommendations.find( ( r ) => {return r.code === 'disable_implicit_cache';} );

        expect( model.cachedWriteTokens ).toBe( 20_000 );
        expect( model.uncachedPromptTokens ).toBe( 0 );
        expect( model.netCacheSavingsUSD ).toBeLessThan( 0 );
        expect( rec ).toBeDefined();
        expect( rec?.severity ).toBe( 'critical' );
        expect( rec?.estimatedSavingsUSD ).toBeGreaterThan( 0 );
        expect( rec?.suggestedAction ).toContain( "promptCache: { mode: 'off' }" );

        const text = formatCacheEfficiencyReport( report );

        expect( text ).toContain( 'disable_implicit_cache' );
        expect( text ).toContain( 'CRITICAL' );
    } );

    it( 'recognizes positive net savings on multi-turn Gemini 4 calls without disable_implicit_cache', () =>
    {
        const tracker = new SpendTracker();
        const afterEffective = new Date( '2027-02-01T00:00:00Z' );

        // Turn 1: implicit cache write (20k)
        tracker.record(
            'gemini-4-carbon',
            { promptTokens : 20_000, completionTokens : 200, totalTokens : 20_200 },
            { provider : 'gemini', now : afterEffective }
        );

        // Turn 2-4: heavy cache reads
        for( let i = 0; i < 3; i++ )
        {
            tracker.record(
                'gemini-4-carbon',
                {
                    promptTokens                     : 20_500,
                    completionTokens                 : 200,
                    totalTokens                      : 20_700,
                    cachedPromptReadTokens           : 20_000,
                    promptTokensInclusiveOfCacheRead : true
                },
                { provider : 'gemini', now : afterEffective }
            );
        }

        const report = tracker.analyzeCacheEfficiency( { now : afterEffective } );

        expect( report.netCacheSavingsUSD ).toBeGreaterThan( 0 );
        expect( report.recommendations.find( ( r ) => {return r.code === 'disable_implicit_cache';} ) ).toBeUndefined();
    } );

    it( 'detects Anthropic 1h TTL mismatch and computes breakEvenReuseRatio', () =>
    {
        const calc = new SpendCalculator();
        const detail = calc.calculate(
            'claude-haiku-5-5',
            {
                promptTokens                      : 2_000,
                completionTokens                  : 100,
                totalTokens                       : 2_100,
                cachedPromptWriteTokens           : 50_000,
                cachedPromptReadTokens            : 5_000,
                promptTokensInclusiveOfCacheRead  : false,
                promptTokensInclusiveOfCacheWrite : false,
                raw                               : {
                    cache_creation : { ephemeral_1h_input_tokens : 50_000 }
                }
            },
            undefined,
            { provider : 'anthropic' }
        );

        const report = analyzeCacheEfficiency( [ detail ] );
        const model = report.byModel[0];
        const ttlRec = report.recommendations.find( ( r ) => {return r.code === 'ttl_mismatch';} );
        const lowHitRec = report.recommendations.find( ( r ) => {return r.code === 'low_cache_hit_rate';} );

        expect( model.cachedWrite1hTokens ).toBe( 50_000 );
        expect( model.breakEvenReuseRatio ).toBeGreaterThan( 0 );
        expect( ttlRec ).toBeDefined();
        expect( ttlRec?.estimatedSavingsUSD ).toBeGreaterThan( 0 );
        expect( lowHitRec ).toBeDefined();
    } );

    it( 'shows zero breakEvenReuseRatio and positive net savings for OpenAI cached reads', () =>
    {
        const tracker = new SpendTracker();

        tracker.record(
            'gpt-6.2-sol',
            {
                promptTokens                     : 10_000,
                completionTokens                 : 200,
                totalTokens                      : 10_200,
                cachedPromptReadTokens           : 8_000,
                promptTokensInclusiveOfCacheRead : true
            },
            { provider : 'openai' }
        );

        const report = tracker.analyzeCacheEfficiency();
        const model = report.byModel[0];

        expect( model.breakEvenReuseRatio ).toBe( 0 );
        expect( model.reuseRatio ).toBe( Number.POSITIVE_INFINITY );
        expect( model.cacheHitRate ).toBeCloseTo( 0.8, 5 );
        expect( model.netCacheSavingsUSD ).toBeGreaterThan( 0 );
    } );

    it( 'flags pricing_cliff_crossed and pricing_cliff_approaching for tiered models', () =>
    {
        const tracker = new SpendTracker();

        // Approaching 272K cliff on gpt-6.2-sol (240K / 272K = 88.2%)
        tracker.record(
            'gpt-6.2-sol',
            { promptTokens : 240_000, completionTokens : 100, totalTokens : 240_100 },
            { provider : 'openai' }
        );

        const approaching = tracker.analyzeCacheEfficiency();

        expect( approaching.recommendations.some( ( r ) => {return r.code === 'pricing_cliff_approaching';} ) ).toBe( true );

        // Crossed 272K cliff
        tracker.record(
            'gpt-6.2-sol',
            { promptTokens : 300_000, completionTokens : 100, totalTokens : 300_100 },
            { provider : 'openai' }
        );

        const crossed = tracker.analyzeCacheEfficiency();
        const rec = crossed.recommendations.find( ( r ) => {return r.code === 'pricing_cliff_crossed';} );

        expect( rec ).toBeDefined();
        expect( rec?.severity ).toBe( 'warning' );
        expect( crossed.byModel[0].cliffCrossedCalls ).toBe( 1 );
        expect( crossed.byModel[0].pricingCliffTokens ).toBe( 272_000 );
    } );

    it( 'tracks unpriced and provider-reported calls as gapCalls', () =>
    {
        const tracker = new SpendTracker();

        tracker.record(
            'unknown-custom-model',
            { promptTokens : 5_000, completionTokens : 100, totalTokens : 5_100 },
            { provider : 'custom' }
        );
        tracker.record(
            'gpt-6.2-sol',
            { promptTokens : 5_000, completionTokens : 100, totalTokens : 5_100, reportedCostUSD : 0.02 },
            { provider : 'openai' }
        );

        const report = tracker.analyzeCacheEfficiency();
        const gapRecs = report.recommendations.filter( ( r ) => {return r.code === 'unpriced_cache_gaps';} );

        expect( gapRecs ).toHaveLength( 2 );
        expect( report.byModel.every( ( m ) => {return m.gapCalls === 1;} ) ).toBe( true );
    } );
} );
