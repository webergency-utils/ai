import type { SpendDetails } from './calculator.js';
import { normalizeUsage } from './calculator.js';
import { type ModelPricing, type PricingRegistry, defaultPricingRegistry } from './pricing.js';

export type CacheEfficiencyRecommendationCode =
    | 'disable_implicit_cache'
    | 'low_cache_hit_rate'
    | 'ttl_mismatch'
    | 'pricing_cliff_crossed'
    | 'pricing_cliff_approaching'
    | 'unpriced_cache_gaps';

export type CacheEfficiencySeverity = 'info' | 'warning' | 'critical';

export interface CacheEfficiencyRecommendation
{
    code                 : CacheEfficiencyRecommendationCode
    severity             : CacheEfficiencySeverity
    model?               : string
    provider?            : string
    message              : string
    estimatedSavingsUSD? : number
    suggestedAction      : string
}

export interface ModelCacheEfficiency
{
    model                        : string
    provider                     : string
    calls                        : number
    totalPromptTokens            : number
    uncachedPromptTokens         : number
    cachedReadTokens             : number
    cachedWriteTokens            : number
    cachedWrite1hTokens          : number
    cacheHitRate                 : number
    reuseRatio                   : number
    actualPromptCostUSD          : number
    baselineNoCachePromptCostUSD : number
    cacheWritePremiumUSD         : number
    cacheReadSavingsUSD          : number
    netCacheSavingsUSD           : number
    breakEvenReuseRatio          : number
    maxPromptTokens              : number
    pricingCliffTokens?          : number
    cliffCrossedCalls            : number
    gapCalls                     : number
}

export interface CacheEfficiencyReport
{
    totalCalls                   : number
    totalPromptTokens            : number
    uncachedPromptTokens         : number
    cachedReadTokens             : number
    cachedWriteTokens            : number
    cachedWrite1hTokens          : number
    overallCacheHitRate          : number
    actualPromptCostUSD          : number
    baselineNoCachePromptCostUSD : number
    cacheWritePremiumUSD         : number
    cacheReadSavingsUSD          : number
    netCacheSavingsUSD           : number
    estimatedPotentialSavingsUSD : number
    byModel                      : ModelCacheEfficiency[]
    recommendations              : CacheEfficiencyRecommendation[]
}

export interface CacheEfficiencyOptions
{
    registry?          : PricingRegistry
    minHealthyHitRate? : number
    cliffWarnRatio?    : number
    minLossUSD?        : number
    now?               : Date
}

interface SpendRecordSource
{
    readonly records    : readonly SpendDetails[]
    readonly calculator : { readonly registry : PricingRegistry }
}

interface ModelAccumulator
{
    model                        : string
    provider                     : string
    calls                        : number
    totalPromptTokens            : number
    uncachedPromptTokens         : number
    cachedReadTokens             : number
    cachedWriteTokens            : number
    cachedWrite1hTokens          : number
    actualPromptCostUSD          : number
    baselineNoCachePromptCostUSD : number
    cacheWritePremiumUSD         : number
    cacheReadSavingsUSD          : number
    maxPromptTokens              : number
    pricingCliffTokens?          : number
    cliffCrossedCalls            : number
    gapCalls                     : number
    hasImplicitWrite             : boolean
    effectivePricing?            : ModelPricing
}

const SEVERITY_ORDER: Record<CacheEfficiencySeverity, number> =
    {
        critical : 0,
        warning  : 1,
        info     : 2
    };

function isSpendTrackerSource( source: SpendRecordSource | readonly SpendDetails[] ): source is SpendRecordSource
{
    return !Array.isArray( source )
        && typeof source === 'object'
        && source !== null
        && 'records' in source
        && 'calculator' in source;
}

function resolveEffectivePricing( pricing: ModelPricing, todayIso: string ): ModelPricing
{
    if( !pricing.scheduledRates || pricing.scheduledRates.length === 0 )
    {
        return pricing;
    }

    const eligible = pricing.scheduledRates
        .filter( ( entry ) => {return entry.effectiveFrom <= todayIso;} )
        .sort( ( a, b ) => {return a.effectiveFrom.localeCompare( b.effectiveFrom );} );

    if( eligible.length === 0 )
    {
        return pricing;
    }

    return eligible[ eligible.length - 1 ].pricing;
}

function findPricingCliff( pricing: ModelPricing ): number | undefined
{
    if( !pricing.tiers || pricing.tiers.length === 0 )
    {
        return undefined;
    }

    let smallest: number | undefined;

    for( const tier of pricing.tiers )
    {
        if( typeof tier.upToPromptTokens === 'number' && Number.isFinite( tier.upToPromptTokens ) && tier.upToPromptTokens > 0 )
        {
            if( smallest === undefined || tier.upToPromptTokens < smallest )
            {
                smallest = tier.upToPromptTokens;
            }
        }
    }

    return smallest;
}

function selectTierInputRate( pricing: ModelPricing, promptTokens: number ): number
{
    if( !pricing.tiers || pricing.tiers.length === 0 )
    {
        return pricing.inputPerMillion;
    }

    const sorted = [ ...pricing.tiers ].sort( ( a, b ) =>
    {
        const au = a.upToPromptTokens ?? Number.POSITIVE_INFINITY;
        const bu = b.upToPromptTokens ?? Number.POSITIVE_INFINITY;

        return au - bu;
    } );

    for( const tier of sorted )
    {
        if( tier.upToPromptTokens === null || promptTokens <= tier.upToPromptTokens )
        {
            return tier.inputPerMillion;
        }
    }

    return pricing.inputPerMillion;
}

function computeBreakEvenReuseRatio( pricing?: ModelPricing ): number
{
    if( !pricing )
    {
        return 0;
    }

    const baseInput = pricing.inputPerMillion;

    if( !( baseInput > 0 ) )
    {
        return 0;
    }

    const writeRate = pricing.cacheWrite5mPerMillion ?? pricing.cacheWritePerMillion;
    const writePremiumPerMillion = writeRate !== undefined ? Math.max( 0, writeRate - baseInput ) : 0;

    if( writePremiumPerMillion === 0 )
    {
        return 0;
    }

    const readRate = pricing.cacheReadPerMillion ?? ( baseInput * 0.5 );
    const readDiscountPerMillion = Math.max( 0, baseInput - readRate );

    if( readDiscountPerMillion === 0 )
    {
        return Number.POSITIVE_INFINITY;
    }

    return writePremiumPerMillion / readDiscountPerMillion;
}

function safeFinite( value: number ): number
{
    return Number.isFinite( value ) ? value : 0;
}

function buildRecommendations(
    modelStats: ModelCacheEfficiency,
    acc: ModelAccumulator,
    options: Required<Pick<CacheEfficiencyOptions, 'minHealthyHitRate' | 'cliffWarnRatio' | 'minLossUSD'>>
): CacheEfficiencyRecommendation[]
{
    const recommendations: CacheEfficiencyRecommendation[] = [];
    const totalWriteTokens = modelStats.cachedWriteTokens + modelStats.cachedWrite1hTokens;
    let flaggedDisableImplicit = false;

    if(
        modelStats.netCacheSavingsUSD < -options.minLossUSD
        && ( acc.hasImplicitWrite || modelStats.provider.toLowerCase() === 'gemini' )
    )
    {
        flaggedDisableImplicit = true;
        recommendations.push( {
            code                : 'disable_implicit_cache',
            severity            : modelStats.cacheHitRate < 0.1 ? 'critical' : 'warning',
            model               : modelStats.model,
            provider            : modelStats.provider,
            message             : `Implicit prompt caching on ${modelStats.provider}:${modelStats.model} increased prompt cost by $${Math.abs( modelStats.netCacheSavingsUSD ).toFixed( 4 )} (${( modelStats.cacheHitRate * 100 ).toFixed( 1 )}% hit rate).`,
            estimatedSavingsUSD : Math.abs( modelStats.netCacheSavingsUSD ),
            suggestedAction     : "Set promptCache: { mode: 'off' } on one-shot or low-reuse calls for this model."
        } );
    }

    if( modelStats.cachedWrite1hTokens > 0 && ( modelStats.reuseRatio < modelStats.breakEvenReuseRatio || modelStats.reuseRatio < 1 ) )
    {
        const pricing = acc.effectivePricing;
        const baseInput = pricing?.inputPerMillion ?? 0;
        const write1hRate = pricing?.cacheWrite1hPerMillion ?? ( baseInput * 2 );
        const write5mRate = pricing?.cacheWrite5mPerMillion ?? pricing?.cacheWritePerMillion ?? ( baseInput * 1.25 );
        const estimatedSavings = baseInput > 0
            ? Math.max( 0, ( modelStats.cachedWrite1hTokens * Math.max( 0, write1hRate - write5mRate ) ) / 1_000_000 )
            : undefined;

        recommendations.push( {
            code            : 'ttl_mismatch',
            severity        : 'warning',
            model           : modelStats.model,
            provider        : modelStats.provider,
            message         : `${modelStats.provider}:${modelStats.model} wrote ${modelStats.cachedWrite1hTokens.toLocaleString( 'en-US' )} 1h-TTL tokens with reuse ratio ${Number.isFinite( modelStats.reuseRatio ) ? modelStats.reuseRatio.toFixed( 2 ) : 'inf'}.`,
            ...( estimatedSavings !== undefined && estimatedSavings > 0 ? { estimatedSavingsUSD : estimatedSavings } : {} ),
            suggestedAction : "Switch promptCache retention from '1h' to '5m' unless prefixes are reused multiple times across >5m gaps."
        } );
    }

    if( totalWriteTokens > 0 && modelStats.cacheHitRate < options.minHealthyHitRate && !flaggedDisableImplicit )
    {
        recommendations.push( {
            code            : 'low_cache_hit_rate',
            severity        : 'warning',
            model           : modelStats.model,
            provider        : modelStats.provider,
            message         : `${modelStats.provider}:${modelStats.model} cache hit rate is ${( modelStats.cacheHitRate * 100 ).toFixed( 1 )}%, below healthy threshold ${( options.minHealthyHitRate * 100 ).toFixed( 0 )}%.`,
            suggestedAction : 'Stabilize static system/tool prefixes, pin promptCache.key, or disable explicit cache breakpoints on high-churn prompts.'
        } );
    }

    if( modelStats.cliffCrossedCalls > 0 && modelStats.pricingCliffTokens !== undefined )
    {
        recommendations.push( {
            code            : 'pricing_cliff_crossed',
            severity        : 'warning',
            model           : modelStats.model,
            provider        : modelStats.provider,
            message         : `${modelStats.provider}:${modelStats.model} crossed the ${modelStats.pricingCliffTokens.toLocaleString( 'en-US' )}-token pricing cliff on ${modelStats.cliffCrossedCalls} call(s) (max ${modelStats.maxPromptTokens.toLocaleString( 'en-US' )} tokens).`,
            suggestedAction : `Attach CacheAwareCompactor with respectPricingCliff: true to keep prompts under ${modelStats.pricingCliffTokens.toLocaleString( 'en-US' )} tokens.`
        } );
    }
    else if(
        modelStats.pricingCliffTokens !== undefined
        && modelStats.maxPromptTokens >= modelStats.pricingCliffTokens * options.cliffWarnRatio
    )
    {
        recommendations.push( {
            code            : 'pricing_cliff_approaching',
            severity        : 'info',
            model           : modelStats.model,
            provider        : modelStats.provider,
            message         : `${modelStats.provider}:${modelStats.model} reached ${modelStats.maxPromptTokens.toLocaleString( 'en-US' )} prompt tokens (${( ( modelStats.maxPromptTokens / modelStats.pricingCliffTokens ) * 100 ).toFixed( 0 )}% of ${modelStats.pricingCliffTokens.toLocaleString( 'en-US' )}-token pricing cliff).`,
            suggestedAction : `Monitor context growth and consider CacheAwareCompactor before crossing ${modelStats.pricingCliffTokens.toLocaleString( 'en-US' )} tokens.`
        } );
    }

    if( modelStats.gapCalls > 0 )
    {
        recommendations.push( {
            code            : 'unpriced_cache_gaps',
            severity        : 'info',
            model           : modelStats.model,
            provider        : modelStats.provider,
            message         : `${modelStats.provider}:${modelStats.model} has ${modelStats.gapCalls} call(s) without local pricing attribution for cache savings analysis.`,
            suggestedAction : 'Pass promptCacheMode to SpendTracker or sync live pricing with syncPricing() for exact cache-write attribution.'
        } );
    }

    return recommendations;
}

export function analyzeCacheEfficiency(
    source: SpendRecordSource | readonly SpendDetails[],
    options: CacheEfficiencyOptions = {}
): CacheEfficiencyReport
{
    const records = isSpendTrackerSource( source ) ? source.records : source;
    const registry = options.registry ?? ( isSpendTrackerSource( source ) ? source.calculator.registry : defaultPricingRegistry );
    const minHealthyHitRate = options.minHealthyHitRate ?? 0.25;
    const cliffWarnRatio = options.cliffWarnRatio ?? 0.85;
    const minLossUSD = options.minLossUSD ?? 0.0001;
    const todayIso = ( options.now ?? new Date() ).toISOString().slice( 0, 10 );

    const groups = new Map<string, ModelAccumulator>();

    for( const record of records )
    {
        const provider = record.provider ?? 'unknown';
        const model = record.model;
        const key = `${provider}:${model}`;

        let acc = groups.get( key );

        if( !acc )
        {
            const resolution = registry.resolve( { provider, model } );
            const effectivePricing = resolution.status === 'priced'
                ? resolveEffectivePricing( resolution.pricing, todayIso )
                : undefined;

            acc = {
                model,
                provider,
                calls                        : 0,
                totalPromptTokens            : 0,
                uncachedPromptTokens         : 0,
                cachedReadTokens             : 0,
                cachedWriteTokens            : 0,
                cachedWrite1hTokens          : 0,
                actualPromptCostUSD          : 0,
                baselineNoCachePromptCostUSD : 0,
                cacheWritePremiumUSD         : 0,
                cacheReadSavingsUSD          : 0,
                maxPromptTokens              : 0,
                pricingCliffTokens           : effectivePricing ? findPricingCliff( effectivePricing ) : undefined,
                cliffCrossedCalls            : 0,
                gapCalls                     : 0,
                hasImplicitWrite             : false,
                effectivePricing
            };

            groups.set( key, acc );
        }

        const normalized = normalizeUsage( record.usage, provider );
        const isImplicitEstimate = Boolean(
            record.gaps?.includes( 'gemini_implicit_cache_write_estimated' )
            && normalized.cachedWriteTokens === 0
            && normalized.uncachedPromptTokens > 0
        );

        const implicitWriteTokens = isImplicitEstimate ? normalized.uncachedPromptTokens : 0;
        const uncachedPromptTokens = isImplicitEstimate ? 0 : normalized.uncachedPromptTokens;
        const cachedWriteTokens = normalized.cachedWriteTokens + implicitWriteTokens;
        const cachedWrite1hTokens = normalized.cachedWrite1hTokens;
        const cachedReadTokens = normalized.cachedReadTokens;
        const callPromptTokens = uncachedPromptTokens + cachedReadTokens + cachedWriteTokens + cachedWrite1hTokens;
        const callWriteTokens = cachedWriteTokens + cachedWrite1hTokens;

        if( isImplicitEstimate )
        {
            acc.hasImplicitWrite = true;
        }

        acc.calls += 1;
        acc.uncachedPromptTokens += uncachedPromptTokens;
        acc.cachedReadTokens += cachedReadTokens;
        acc.cachedWriteTokens += cachedWriteTokens;
        acc.cachedWrite1hTokens += cachedWrite1hTokens;
        acc.totalPromptTokens += callPromptTokens;

        if( callPromptTokens > acc.maxPromptTokens )
        {
            acc.maxPromptTokens = callPromptTokens;
        }

        if( acc.pricingCliffTokens !== undefined && callPromptTokens > acc.pricingCliffTokens )
        {
            acc.cliffCrossedCalls += 1;
        }

        const actualPromptCost = safeFinite(
            ( record.inputCost ?? 0 ) + ( record.cacheReadCost ?? 0 ) + ( record.cacheWriteCost ?? 0 )
        );

        if( acc.effectivePricing && !record.unpriced && record.costSource !== 'provider' )
        {
            const baseInputRate = selectTierInputRate( acc.effectivePricing, callPromptTokens );
            const baselineNoCache = ( callPromptTokens * baseInputRate ) / 1_000_000;
            const writeBaseCost = ( callWriteTokens * baseInputRate ) / 1_000_000;
            const readBaseCost = ( cachedReadTokens * baseInputRate ) / 1_000_000;
            const writePremium = Math.max( 0, ( record.cacheWriteCost ?? 0 ) - writeBaseCost );
            const readSavings = Math.max( 0, readBaseCost - ( record.cacheReadCost ?? 0 ) );

            acc.actualPromptCostUSD += actualPromptCost;
            acc.baselineNoCachePromptCostUSD += safeFinite( baselineNoCache );
            acc.cacheWritePremiumUSD += safeFinite( writePremium );
            acc.cacheReadSavingsUSD += safeFinite( readSavings );
        }
        else
        {
            acc.actualPromptCostUSD += actualPromptCost;
            acc.baselineNoCachePromptCostUSD += actualPromptCost;
            acc.gapCalls += 1;
        }
    }

    const byModel: ModelCacheEfficiency[] = [];
    const recommendations: CacheEfficiencyRecommendation[] = [];

    let totalCalls = 0;
    let totalPromptTokens = 0;
    let uncachedPromptTokens = 0;
    let cachedReadTokens = 0;
    let cachedWriteTokens = 0;
    let cachedWrite1hTokens = 0;
    let actualPromptCostUSD = 0;
    let baselineNoCachePromptCostUSD = 0;
    let cacheWritePremiumUSD = 0;
    let cacheReadSavingsUSD = 0;

    for( const acc of groups.values() )
    {
        const totalWriteTokens = acc.cachedWriteTokens + acc.cachedWrite1hTokens;
        const cacheHitRate = acc.totalPromptTokens > 0
            ? acc.cachedReadTokens / acc.totalPromptTokens
            : 0;
        const reuseRatio = totalWriteTokens > 0
            ? acc.cachedReadTokens / totalWriteTokens
            : ( acc.cachedReadTokens > 0 ? Number.POSITIVE_INFINITY : 0 );
        const netCacheSavingsUSD = safeFinite( acc.cacheReadSavingsUSD - acc.cacheWritePremiumUSD );
        const breakEvenReuseRatio = computeBreakEvenReuseRatio( acc.effectivePricing );

        const stats: ModelCacheEfficiency = {
            model                        : acc.model,
            provider                     : acc.provider,
            calls                        : acc.calls,
            totalPromptTokens            : acc.totalPromptTokens,
            uncachedPromptTokens         : acc.uncachedPromptTokens,
            cachedReadTokens             : acc.cachedReadTokens,
            cachedWriteTokens            : acc.cachedWriteTokens,
            cachedWrite1hTokens          : acc.cachedWrite1hTokens,
            cacheHitRate,
            reuseRatio,
            actualPromptCostUSD          : safeFinite( acc.actualPromptCostUSD ),
            baselineNoCachePromptCostUSD : safeFinite( acc.baselineNoCachePromptCostUSD ),
            cacheWritePremiumUSD         : safeFinite( acc.cacheWritePremiumUSD ),
            cacheReadSavingsUSD          : safeFinite( acc.cacheReadSavingsUSD ),
            netCacheSavingsUSD,
            breakEvenReuseRatio,
            maxPromptTokens              : acc.maxPromptTokens,
            ...( acc.pricingCliffTokens !== undefined ? { pricingCliffTokens : acc.pricingCliffTokens } : {} ),
            cliffCrossedCalls            : acc.cliffCrossedCalls,
            gapCalls                     : acc.gapCalls
        };

        byModel.push( stats );
        recommendations.push( ...buildRecommendations( stats, acc, { minHealthyHitRate, cliffWarnRatio, minLossUSD } ) );

        totalCalls += acc.calls;
        totalPromptTokens += acc.totalPromptTokens;
        uncachedPromptTokens += acc.uncachedPromptTokens;
        cachedReadTokens += acc.cachedReadTokens;
        cachedWriteTokens += acc.cachedWriteTokens;
        cachedWrite1hTokens += acc.cachedWrite1hTokens;
        actualPromptCostUSD += stats.actualPromptCostUSD;
        baselineNoCachePromptCostUSD += stats.baselineNoCachePromptCostUSD;
        cacheWritePremiumUSD += stats.cacheWritePremiumUSD;
        cacheReadSavingsUSD += stats.cacheReadSavingsUSD;
    }

    byModel.sort( ( a, b ) => {return b.totalPromptTokens - a.totalPromptTokens;} );
    recommendations.sort( ( a, b ) =>
    {
        const severityDiff = SEVERITY_ORDER[ a.severity ] - SEVERITY_ORDER[ b.severity ];

        if( severityDiff !== 0 )
        {
            return severityDiff;
        }

        return ( b.estimatedSavingsUSD ?? 0 ) - ( a.estimatedSavingsUSD ?? 0 );
    } );

    const netCacheSavingsUSD = safeFinite( cacheReadSavingsUSD - cacheWritePremiumUSD );
    const estimatedPotentialSavingsUSD = safeFinite(
        recommendations.reduce( ( sum, rec ) => {return sum + ( rec.estimatedSavingsUSD ?? 0 );}, 0 )
    );

    return {
        totalCalls,
        totalPromptTokens,
        uncachedPromptTokens,
        cachedReadTokens,
        cachedWriteTokens,
        cachedWrite1hTokens,
        overallCacheHitRate          : totalPromptTokens > 0 ? cachedReadTokens / totalPromptTokens : 0,
        actualPromptCostUSD          : safeFinite( actualPromptCostUSD ),
        baselineNoCachePromptCostUSD : safeFinite( baselineNoCachePromptCostUSD ),
        cacheWritePremiumUSD         : safeFinite( cacheWritePremiumUSD ),
        cacheReadSavingsUSD          : safeFinite( cacheReadSavingsUSD ),
        netCacheSavingsUSD,
        estimatedPotentialSavingsUSD,
        byModel,
        recommendations
    };
}

export function formatCacheEfficiencyReport( report: CacheEfficiencyReport ): string
{
    const lines: string[] = [
        'Cache Efficiency Report',
        `Calls: ${report.totalCalls} | Prompt tokens: ${report.totalPromptTokens.toLocaleString( 'en-US' )} | Hit rate: ${( report.overallCacheHitRate * 100 ).toFixed( 1 )}%`,
        `Actual prompt cost: $${report.actualPromptCostUSD.toFixed( 4 )} | Baseline (no cache): $${report.baselineNoCachePromptCostUSD.toFixed( 4 )} | Net savings: $${report.netCacheSavingsUSD.toFixed( 4 )}`
    ];

    if( report.byModel.length > 0 )
    {
        lines.push( 'Models:' );

        for( const model of report.byModel )
        {
            const ratio = Number.isFinite( model.reuseRatio ) ? model.reuseRatio.toFixed( 2 ) : 'inf';
            lines.push(
                `- ${model.provider}:${model.model} (${model.calls} calls) | hit ${( model.cacheHitRate * 100 ).toFixed( 1 )}% | reuse ${ratio}x | net $${model.netCacheSavingsUSD.toFixed( 4 )}`
            );
        }
    }

    if( report.recommendations.length > 0 )
    {
        lines.push( 'Recommendations:' );

        for( const rec of report.recommendations )
        {
            const savings = rec.estimatedSavingsUSD !== undefined ? ` (~$${rec.estimatedSavingsUSD.toFixed( 4 )} potential savings)` : '';
            lines.push( `- [${rec.severity.toUpperCase()}] ${rec.code}: ${rec.message}${savings} -> ${rec.suggestedAction}` );
        }
    }

    return lines.join( '\n' );
}
