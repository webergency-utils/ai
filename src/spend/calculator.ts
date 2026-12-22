import type { PromptCacheMode, UsageMetrics } from '../core/types.js';
import { 
    type ModelPricing, 
    type PricingIdentity, 
    type PricingResolution,
    PricingRegistry, 
    defaultPricingRegistry 
} from './pricing.js';

export interface SpendDetails
{
    model           : string
    provider?       : string
    inputCost       : number
    outputCost      : number
    cacheReadCost?  : number
    cacheWriteCost? : number
    reasoningCost?  : number
    totalCost       : number
    currency        : 'USD'
    usage           : UsageMetrics
    costSource?     : 'provider' | 'calculated'
    unpriced?       : true
    free?           : true
    pricingKey?     : string
    gaps?           : string[]
}

export interface CalculateSpendOptions
{
    provider?        : string
    baseUrl?         : string
    customPricing?   : ModelPricing
    promptCacheMode? : PromptCacheMode
    /** Reference timestamp for date-gated scheduled rates and cache-write billing */
    now?             : Date
    /**
     * Service tier / residency multipliers — applied when priced, otherwise recorded as gaps.
     */
    serviceTier?     : Array<'batch' | 'flex' | 'priority' | 'data_residency' | string>
}

export interface NormalizedUsage
{
    uncachedPromptTokens : number
    cachedReadTokens     : number
    cachedWriteTokens    : number
    cachedWrite1hTokens  : number
    outputTokens         : number
    /** Extra billable output (e.g. Gemini thoughts) not already in completionTokens */
    extraOutputTokens    : number
}

export function normalizeUsage( usage: UsageMetrics, provider?: string ): NormalizedUsage
{
    const raw = ( usage.raw && typeof usage.raw === 'object' ) 
        ? usage.raw as Record<string, unknown> 
        : undefined;
    const cachedRead = usage.cachedPromptReadTokens ?? 0;
    const cachedWrite = usage.cachedPromptWriteTokens ?? 0;

    let cachedWrite1h = 0;

    if( raw )
    {
        const creation = raw.cache_creation as Record<string, unknown> | undefined;
        const ephemeral1h = Number( 
            creation?.ephemeral_1h_input_tokens 
            ?? raw.cache_creation_ephemeral_1h_tokens 
            ?? 0 
        );

        if( Number.isFinite( ephemeral1h ) && ephemeral1h > 0 )
        {
            cachedWrite1h = ephemeral1h;
        }
    }

    // OpenAI / DeepSeek: prompt_tokens includes cached_tokens.
    const promptIncludesCache = Boolean( 
        raw && ( 'prompt_tokens_details' in raw || provider === 'openai' || provider === 'deepseek' || provider === 'groq' )
    );

    // Gemini: promptTokenCount typically includes cachedContentTokenCount.
    const geminiIncludesCache = Boolean( 
        raw && ( 'cachedContentTokenCount' in raw || provider === 'gemini' ) 
        && cachedRead > 0 
    );

    const readInclusive = usage.promptTokensInclusiveOfCacheRead !== undefined
        ? usage.promptTokensInclusiveOfCacheRead
        : ( promptIncludesCache || geminiIncludesCache );

    const promptDetails = ( raw?.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object' )
        ? raw.prompt_tokens_details as Record<string, unknown>
        : undefined;

    const writeInclusive = usage.promptTokensInclusiveOfCacheWrite !== undefined
        ? usage.promptTokensInclusiveOfCacheWrite
        : Boolean( promptDetails && 'cache_write_tokens' in promptDetails );

    let uncachedPromptTokens = usage.promptTokens;

    if( readInclusive && cachedRead > 0 )
    {
        uncachedPromptTokens -= cachedRead;
    }

    if( writeInclusive && cachedWrite > 0 )
    {
        uncachedPromptTokens -= cachedWrite;
    }

    uncachedPromptTokens = Math.max( 0, uncachedPromptTokens );

    let extraOutputTokens = 0;
    const thoughts = Number( raw?.thoughtsTokenCount ?? 0 );

    if( Number.isFinite( thoughts ) && thoughts > 0 )
    {
        // Gemini thoughts are separate from candidatesTokenCount (R27).
        extraOutputTokens = thoughts;
    }

    return {
        uncachedPromptTokens,
        cachedReadTokens    : cachedRead,
        cachedWriteTokens   : Math.max( 0, cachedWrite - cachedWrite1h ),
        cachedWrite1hTokens : cachedWrite1h,
        outputTokens        : usage.completionTokens,
        extraOutputTokens
    };
}

function selectTierRates( 
    pricing: ModelPricing, 
    promptTokens: number 
): Pick<ModelPricing, 'inputPerMillion' | 'outputPerMillion' | 'cacheReadPerMillion' | 'cacheWritePerMillion' | 'cacheWrite5mPerMillion' | 'cacheWrite1hPerMillion'>
{
    if( !pricing.tiers || pricing.tiers.length === 0 )
    {
        return pricing;
    }

    const sorted = [ ...pricing.tiers ].sort( ( a, b ) => 
    {
        const au = a.upToPromptTokens ?? Number.POSITIVE_INFINITY;
        const bu = b.upToPromptTokens ?? Number.POSITIVE_INFINITY;

        return au - bu;
    } );

    for( const tier of sorted )
    {
        const upTo = tier.upToPromptTokens;

        if( upTo === null || promptTokens <= upTo )
        {
            return {
                inputPerMillion        : tier.inputPerMillion,
                outputPerMillion       : tier.outputPerMillion,
                cacheReadPerMillion    : tier.cacheReadPerMillion ?? pricing.cacheReadPerMillion,
                cacheWritePerMillion   : tier.cacheWritePerMillion ?? pricing.cacheWritePerMillion,
                cacheWrite5mPerMillion : tier.cacheWrite5mPerMillion ?? tier.cacheWritePerMillion ?? pricing.cacheWrite5mPerMillion,
                cacheWrite1hPerMillion : tier.cacheWrite1hPerMillion ?? pricing.cacheWrite1hPerMillion
            };
        }
    }

    return pricing;
}

function resolveEffectivePricing( pricing: ModelPricing, todayIso: string ): ModelPricing
{
    if( !pricing.scheduledRates || pricing.scheduledRates.length === 0 )
    {
        return pricing;
    }

    const eligible = pricing.scheduledRates
        .filter( ( entry ) => entry.effectiveFrom <= todayIso )
        .sort( ( a, b ) => a.effectiveFrom.localeCompare( b.effectiveFrom ) );

    if( eligible.length === 0 )
    {
        return pricing;
    }

    return eligible[ eligible.length - 1 ].pricing;
}

function resolveServiceTiers( options?: CalculateSpendOptions, usage?: UsageMetrics ): string[]
{
    const seen = new Set<string>();
    const tiers: string[] = [];

    const add = ( raw?: string ): void =>
    {
        if( !raw ){return;}

        const norm = raw.toLowerCase();

        if( norm === 'standard' || norm === 'default' || seen.has( norm ) ){return;}

        seen.add( norm );
        tiers.push( norm );
    };

    if( options?.serviceTier )
    {
        for( const tier of options.serviceTier )
        {
            add( tier );
        }
    }

    add( usage?.serviceTier );

    return tiers;
}

export class SpendCalculator
{
    readonly #registry: PricingRegistry;

    constructor( registry: PricingRegistry = defaultPricingRegistry )
    {
        this.#registry = registry;
    }

    public get registry(): PricingRegistry
    {
        return this.#registry;
    }

    public resolvePricing( identity: PricingIdentity ): PricingResolution
    {
        return this.#registry.resolve( identity );
    }

    public calculate( 
        model: string, 
        usage: UsageMetrics, 
        customPricing?: ModelPricing,
        options?: CalculateSpendOptions 
    ): SpendDetails
    {
        const provider = options?.provider;
        const gaps: string[] = [];
        const serviceTiers = resolveServiceTiers( options, usage );
        const todayIso = ( options?.now ?? new Date() ).toISOString().slice( 0, 10 );

        if( 
            !customPricing 
            && typeof usage.reportedCostUSD === 'number' 
            && Number.isFinite( usage.reportedCostUSD ) 
            && usage.reportedCostUSD >= 0 
        )
        {
            return {
                model,
                provider,
                inputCost  : 0,
                outputCost : 0,
                totalCost  : usage.reportedCostUSD,
                currency   : 'USD',
                usage,
                costSource : 'provider',
                pricingKey : 'provider_reported',
                gaps       : gaps.length > 0 ? gaps : undefined
            };
        }

        if( customPricing )
        {
            return this.#bill( model, usage, customPricing, {
                provider,
                pricingKey      : 'custom',
                gaps,
                serviceTiers,
                todayIso,
                promptCacheMode : options?.promptCacheMode
            } );
        }

        const resolution = this.#registry.resolve( {
            provider : provider ?? 'unknown',
            model,
            baseUrl  : options?.baseUrl
        } );

        if( resolution.status === 'unpriced' )
        {
            for( const tier of serviceTiers )
            {
                gaps.push( `unpriced_service_tier:${tier}` );
            }

            return {
                model,
                provider,
                inputCost  : 0,
                outputCost : 0,
                totalCost  : 0,
                currency   : 'USD',
                usage,
                unpriced   : true,
                gaps       : gaps.length > 0 ? gaps : undefined
            };
        }

        if( resolution.status === 'free' )
        {
            for( const tier of serviceTiers )
            {
                gaps.push( `unpriced_service_tier:${tier}` );
            }

            return {
                model,
                provider,
                inputCost  : 0,
                outputCost : 0,
                totalCost  : 0,
                currency   : 'USD',
                usage,
                free       : true,
                pricingKey : resolution.key,
                gaps       : gaps.length > 0 ? gaps : undefined
            };
        }

        return this.#bill( model, usage, resolution.pricing, {
            provider,
            pricingKey      : resolution.key,
            gaps,
            serviceTiers,
            todayIso,
            promptCacheMode : options?.promptCacheMode
        } );
    }

    #bill( 
        model: string, 
        usage: UsageMetrics, 
        pricing: ModelPricing,
        meta: {
            provider?        : string
            pricingKey?      : string
            gaps             : string[]
            serviceTiers     : string[]
            todayIso         : string
            promptCacheMode? : PromptCacheMode
        }
    ): SpendDetails
    {
        const effectivePricing = resolveEffectivePricing( pricing, meta.todayIso );
        const normalized = normalizeUsage( usage, meta.provider ?? effectivePricing.provider );
        const totalPromptTokens = normalized.uncachedPromptTokens 
            + normalized.cachedReadTokens 
            + normalized.cachedWriteTokens 
            + normalized.cachedWrite1hTokens;
        const rates = selectTierRates( effectivePricing, totalPromptTokens );

        let inputCost = ( normalized.uncachedPromptTokens * rates.inputPerMillion ) / 1_000_000;
        const billableOutput = normalized.outputTokens + normalized.extraOutputTokens;
        let outputCost = ( billableOutput * rates.outputPerMillion ) / 1_000_000;

        let cacheReadCost: number | undefined;

        if( normalized.cachedReadTokens > 0 )
        {
            const rate = rates.cacheReadPerMillion ?? ( rates.inputPerMillion * 0.5 );
            cacheReadCost = ( normalized.cachedReadTokens * rate ) / 1_000_000;
        }

        let cacheWriteCost: number | undefined;
        const write5mRate = rates.cacheWrite5mPerMillion 
            ?? rates.cacheWritePerMillion 
            ?? effectivePricing.cacheWrite5mPerMillion 
            ?? effectivePricing.cacheWritePerMillion 
            ?? ( rates.inputPerMillion * 1.25 );
        const write1hRate = rates.cacheWrite1hPerMillion 
            ?? effectivePricing.cacheWrite1hPerMillion 
            ?? ( rates.inputPerMillion * 2 );

        if( normalized.cachedWriteTokens > 0 || normalized.cachedWrite1hTokens > 0 )
        {
            cacheWriteCost = 
                ( ( normalized.cachedWriteTokens * write5mRate ) / 1_000_000 )
                + ( ( normalized.cachedWrite1hTokens * write1hRate ) / 1_000_000 );
        }

        if( 
            effectivePricing.implicitCacheMinTokens !== undefined 
            && effectivePricing.cacheWritePerMillion !== undefined 
            && ( !effectivePricing.cacheWriteEffectiveFrom || meta.todayIso >= effectivePricing.cacheWriteEffectiveFrom ) 
            && meta.promptCacheMode !== 'off' 
            && normalized.cachedWriteTokens === 0 
            && normalized.uncachedPromptTokens >= effectivePricing.implicitCacheMinTokens 
        )
        {
            cacheWriteCost = ( cacheWriteCost ?? 0 ) 
                + ( ( normalized.uncachedPromptTokens * effectivePricing.cacheWritePerMillion ) / 1_000_000 );
            inputCost = 0;
            meta.gaps.push( 'gemini_implicit_cache_write_estimated' );
        }

        // OpenAI/DeepSeek reasoning tokens are already inside completionTokens — do not add again (R27).
        let reasoningCost: number | undefined;
        const reasoning = usage.reasoningTokens ?? 0;
        const reasoningIncludedInCompletion = Boolean( 
            usage.raw 
            && typeof usage.raw === 'object' 
            && 'completion_tokens_details' in ( usage.raw as object ) 
        );

        if( 
            reasoning > 0 
            && effectivePricing.reasoningPerMillion !== undefined 
            && !reasoningIncludedInCompletion 
            && normalized.extraOutputTokens === 0 
        )
        {
            reasoningCost = ( reasoning * effectivePricing.reasoningPerMillion ) / 1_000_000;
        }

        let tierMultiplier = 1;
        const multipliers = effectivePricing.serviceTierMultipliers;

        for( const tier of meta.serviceTiers )
        {
            const mult = ( multipliers && Object.hasOwn( multipliers, tier ) )
                ? multipliers[ tier as keyof typeof multipliers ]
                : undefined;

            if( typeof mult === 'number' && Number.isFinite( mult ) && mult >= 0 )
            {
                tierMultiplier *= mult;
            }
            else
            {
                meta.gaps.push( `unpriced_service_tier:${tier}` );
            }
        }

        if( tierMultiplier !== 1 )
        {
            inputCost *= tierMultiplier;
            outputCost *= tierMultiplier;

            if( cacheReadCost !== undefined )
            {
                cacheReadCost *= tierMultiplier;
            }

            if( cacheWriteCost !== undefined )
            {
                cacheWriteCost *= tierMultiplier;
            }

            if( reasoningCost !== undefined )
            {
                reasoningCost *= tierMultiplier;
            }
        }

        const totalCost = inputCost + 
            outputCost + 
            ( cacheReadCost ?? 0 ) + 
            ( cacheWriteCost ?? 0 ) + 
            ( reasoningCost ?? 0 );

        return {
            model,
            provider   : meta.provider ?? effectivePricing.provider,
            inputCost,
            outputCost,
            cacheReadCost,
            cacheWriteCost,
            reasoningCost,
            totalCost,
            currency   : 'USD',
            usage,
            costSource : 'calculated',
            pricingKey : meta.pricingKey,
            gaps       : meta.gaps.length > 0 ? meta.gaps : undefined
        };
    }
}

export const defaultSpendCalculator = new SpendCalculator();

export function calculateSpend( 
    model: string, 
    usage: UsageMetrics, 
    customPricing?: ModelPricing,
    options?: CalculateSpendOptions 
): SpendDetails
{
    return defaultSpendCalculator.calculate( model, usage, customPricing, options );
}
