export interface PricingTier
{
    /** Inclusive upper bound on prompt tokens for this tier; omit / null for open-ended. */
    upToPromptTokens        : number | null
    inputPerMillion         : number
    outputPerMillion        : number
    cacheReadPerMillion?    : number
    cacheWritePerMillion?   : number
    cacheWrite5mPerMillion? : number
    cacheWrite1hPerMillion? : number
}

export type ScheduledModelPricing =
    {
        effectiveFrom : string
        pricing       : Omit<ModelPricing, 'scheduledRates'>
    };

export interface ModelPricing
{
    inputPerMillion          : number
    outputPerMillion         : number
    cacheReadPerMillion?     : number
    /** Default / 5-minute Anthropic cache-write rate */
    cacheWritePerMillion?    : number
    cacheWrite5mPerMillion?  : number
    cacheWrite1hPerMillion?  : number
    reasoningPerMillion?     : number
    /** ISO date (YYYY-MM-DD) when this price becomes effective */
    effectiveFrom?           : string
    /** Minimum uncached prompt tokens triggering implicit cache-write billing */
    implicitCacheMinTokens?  : number
    /** ISO date (YYYY-MM-DD) when implicit cache-write billing begins */
    cacheWriteEffectiveFrom? : string
    /** Date-gated pricing overrides selected by `effectiveFrom <= today` */
    scheduledRates?          : ScheduledModelPricing[]
    /** Service-tier / residency multipliers applied to computed costs */
    serviceTierMultipliers?  : Partial<Record<'batch' | 'flex' | 'priority' | 'data_residency', number>>
    tiers?                   : PricingTier[]
    /** Declared free class (e.g. default local Ollama) */
    free?                    : boolean
    provider?                : string
}

export interface PricingIdentity
{
    provider  : string
    model     : string
    baseUrl?  : string
}

export type PricingResolution =
    | { status : 'priced', pricing : ModelPricing, key : string }
    | { status : 'free', pricing : ModelPricing, key : string }
    | { status : 'unpriced', reason : 'unknown_model' | 'custom_base_url' }

export interface PricingChangeEvent
{
    model     : string
    previous? : ModelPricing
    current   : ModelPricing
}

export type PricingChangeListener = ( event: PricingChangeEvent ) => void;

export type PricingUpdater = () => Promise<Record<string, ModelPricing>> | Record<string, ModelPricing>;

export const DEFAULT_PROVIDER_BASE_URLS: Record<string, string> = 
    {
        openai    : 'https://api.openai.com/v1',
        anthropic : 'https://api.anthropic.com',
        gemini    : 'https://generativelanguage.googleapis.com/v1beta',
        groq      : 'https://api.groq.com/openai/v1',
        deepseek  : 'https://api.deepseek.com',
        mistral   : 'https://api.mistral.ai/v1',
        ollama    : 'http://127.0.0.1:11434',
        typesafe  : 'https://api.typesafe.ai'
    };

/** Recognized snapshot / date suffixes for prefix price matching (R25, R51). */
const RECOGNIZED_SUFFIX = /^(-\d{4}-\d{2}-\d{2}|-\d{8}|-latest|-preview(?:-\d+)?)$/i;

export function isRecognizedModelSuffix( remainder: string ): boolean
{
    if( !remainder )
    {
        return true;
    }

    return RECOGNIZED_SUFFIX.test( remainder );
}

export function pricingKey( provider: string, model: string ): string
{
    return `${provider.toLowerCase()}:${model.toLowerCase()}`;
}

export function normalizeBaseUrl( url: string ): string
{
    let end = url.length;

    while( end > 0 && url.charCodeAt( end - 1 ) === 47 /* '/' */ )
    {
        end -= 1;
    }

    return url.slice( 0, end ).toLowerCase();
}

export function isDefaultProviderBaseUrl( provider: string, baseUrl?: string ): boolean
{
    if( baseUrl === undefined || baseUrl === '' )
    {
        return true;
    }

    const defaults = DEFAULT_PROVIDER_BASE_URLS[ provider.toLowerCase() ];

    if( !defaults )
    {
        return false;
    }

    return normalizeBaseUrl( baseUrl ) === normalizeBaseUrl( defaults );
}

/**
 * Discontinued request IDs remapped to the model Google actually serves and bills.
 * Applied before pricing lookup so spend uses replacement rates (e.g. 3.5 Flash → 3.6 Flash).
 */
export const PRICING_MODEL_REDIRECTS: Readonly<Record<string, string>> =
    {
        'gemini:gemini-3.5-flash'           : 'gemini:gemini-3.6-flash',
        'gemini-3.5-flash'                  : 'gemini-3.6-flash',
        'gemini:gemini-3.7-flash'           : 'gemini:gemini-3.8-flash',
        'gemini-3.7-flash'                  : 'gemini-3.8-flash',
        'gemini:gemini-2.5-pro'             : 'gemini:gemini-3.8-flash',
        'gemini-2.5-pro'                    : 'gemini-3.8-flash',
        'gemini:gemini-2.5-flash'           : 'gemini:gemini-3.5-flash-lite',
        'gemini-2.5-flash'                  : 'gemini-3.5-flash-lite',
        'gemini:gemini-embedding-2-preview' : 'gemini:gemini-embedding-2',
        'gemini-embedding-2-preview'        : 'gemini-embedding-2'
    };

/**
 * Resolve a discontinued model id to the id used for pricing lookup.
 * Accepts bare (`gemini-3.5-flash`) or `provider:model` keys.
 * Pass a registry redirect map to include learned aliases; defaults to the seed table.
 */
export function resolvePricingModelId( 
    model: string, 
    redirects: ReadonlyMap<string, string> | Readonly<Record<string, string>> = PRICING_MODEL_REDIRECTS 
): string
{
    const norm = model.toLowerCase();

    if( redirects instanceof Map )
    {
        return redirects.get( norm ) ?? norm;
    }

    return Object.hasOwn( redirects, norm )
        ? ( redirects as Readonly<Record<string, string>> )[ norm ]
        : norm;
}

function bareModelId( model: string ): string
{
    const colon = model.indexOf( ':' );

    return colon >= 0 ? model.slice( colon + 1 ) : model;
}

/**
 * Built-in prices for supported providers (R33 / R52).
 * Keys are `provider:model`. Bare model aliases are also registered for lookup.
 * DeepSeek entries use peak (cache-miss) rates.
 * Gemini 3.x Flash list rates (post-intro); 3.5/3.7 Flash redirect via {@link PRICING_MODEL_REDIRECTS}.
 */
const OPENAI_TIER_MULTIPLIERS    = { batch : 0.5, flex : 0.5 } as const;
const GEMINI_TIER_MULTIPLIERS    = { batch : 0.5, flex : 0.5, priority : 1.8 } as const;
const ANTHROPIC_TIER_MULTIPLIERS = { batch : 0.5, data_residency : 1.1 } as const;
const MISTRAL_TIER_MULTIPLIERS   = { batch : 0.5, data_residency : 1.1 } as const;

const GEMINI_FLASH_SCHEDULED_RATES: ScheduledModelPricing[] =
    [
        {
            effectiveFrom : '2026-01-01',
            pricing       : {
                provider               : 'gemini',
                inputPerMillion        : 0.75,
                outputPerMillion       : 3.75,
                cacheReadPerMillion    : 0.075,
                serviceTierMultipliers : GEMINI_TIER_MULTIPLIERS
            }
        },
        {
            effectiveFrom : '2027-01-01',
            pricing       : {
                provider               : 'gemini',
                inputPerMillion        : 1.50,
                outputPerMillion       : 7.50,
                cacheReadPerMillion    : 0.15,
                serviceTierMultipliers : GEMINI_TIER_MULTIPLIERS
            }
        }
    ];

export const DEFAULT_PRICING: Record<string, ModelPricing> = 
    {
        'openai:gpt-6.3-astra' : {
            provider               : 'openai',
            inputPerMillion        : 8.00,
            outputPerMillion       : 40.00,
            cacheReadPerMillion    : 0.40,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS,
            tiers                  : [
                {
                    upToPromptTokens    : 272_000,
                    inputPerMillion     : 8.00,
                    outputPerMillion    : 40.00,
                    cacheReadPerMillion : 0.40
                },
                {
                    upToPromptTokens    : null,
                    inputPerMillion     : 16.00,
                    outputPerMillion    : 60.00,
                    cacheReadPerMillion : 0.80
                }
            ]
        },
        'openai:gpt-6.2-sol' : {
            provider               : 'openai',
            inputPerMillion        : 2.00,
            outputPerMillion       : 10.00,
            cacheReadPerMillion    : 0.10,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS,
            tiers                  : [
                {
                    upToPromptTokens    : 272_000,
                    inputPerMillion     : 2.00,
                    outputPerMillion    : 10.00,
                    cacheReadPerMillion : 0.10
                },
                {
                    upToPromptTokens    : null,
                    inputPerMillion     : 4.00,
                    outputPerMillion    : 15.00,
                    cacheReadPerMillion : 0.20
                }
            ]
        },
        'openai:gpt-6.1-terra' : {
            provider               : 'openai',
            inputPerMillion        : 1.00,
            outputPerMillion       : 5.00,
            cacheReadPerMillion    : 0.05,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS,
            tiers                  : [
                {
                    upToPromptTokens    : 272_000,
                    inputPerMillion     : 1.00,
                    outputPerMillion    : 5.00,
                    cacheReadPerMillion : 0.05
                },
                {
                    upToPromptTokens    : null,
                    inputPerMillion     : 2.00,
                    outputPerMillion    : 7.50,
                    cacheReadPerMillion : 0.10
                }
            ]
        },
        'openai:gpt-6-luna' : {
            provider               : 'openai',
            inputPerMillion        : 0.10,
            outputPerMillion       : 0.50,
            cacheReadPerMillion    : 0.01,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS,
            tiers                  : [
                {
                    upToPromptTokens    : 272_000,
                    inputPerMillion     : 0.10,
                    outputPerMillion    : 0.50,
                    cacheReadPerMillion : 0.01
                },
                {
                    upToPromptTokens    : null,
                    inputPerMillion     : 0.20,
                    outputPerMillion    : 0.75,
                    cacheReadPerMillion : 0.02
                }
            ]
        },
        'openai:gpt-5.2' : {
            provider               : 'openai',
            inputPerMillion        : 1.75,
            outputPerMillion       : 14.00,
            cacheReadPerMillion    : 0.175,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS
        },
        'openai:gpt-5' : {
            provider               : 'openai',
            inputPerMillion        : 1.25,
            outputPerMillion       : 10.00,
            cacheReadPerMillion    : 0.125,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS
        },
        'openai:gpt-4.1' : {
            provider               : 'openai',
            inputPerMillion        : 2.00,
            outputPerMillion       : 8.00,
            cacheReadPerMillion    : 0.50,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS
        },
        'openai:gpt-4.1-mini' : {
            provider               : 'openai',
            inputPerMillion        : 0.40,
            outputPerMillion       : 1.60,
            cacheReadPerMillion    : 0.10,
            serviceTierMultipliers : OPENAI_TIER_MULTIPLIERS
        },
        'openai:text-embedding-3-small' : {
            provider         : 'openai',
            inputPerMillion  : 0.02,
            outputPerMillion : 0
        },
        'openai:text-embedding-3-large' : {
            provider         : 'openai',
            inputPerMillion  : 0.13,
            outputPerMillion : 0
        },
        'openai:text-embedding-ada-002' : {
            provider         : 'openai',
            inputPerMillion  : 0.10,
            outputPerMillion : 0
        },
        'openai:gpt-4o' : {
            provider            : 'openai',
            inputPerMillion     : 2.50,
            outputPerMillion    : 10.00,
            cacheReadPerMillion : 1.25
        },
        'openai:gpt-4o-mini' : {
            provider            : 'openai',
            inputPerMillion     : 0.15,
            outputPerMillion    : 0.60,
            cacheReadPerMillion : 0.075
        },
        'openai:o1' : {
            provider            : 'openai',
            inputPerMillion     : 15.00,
            outputPerMillion    : 60.00,
            cacheReadPerMillion : 7.50
        },
        'openai:o3-mini' : {
            provider            : 'openai',
            inputPerMillion     : 1.10,
            outputPerMillion    : 4.40,
            cacheReadPerMillion : 0.55
        },

        'anthropic:claude-fable-5-2' : {
            provider               : 'anthropic',
            inputPerMillion        : 8.00,
            outputPerMillion       : 40.00,
            cacheReadPerMillion    : 0.20,
            cacheWritePerMillion   : 10.00,
            cacheWrite5mPerMillion : 10.00,
            cacheWrite1hPerMillion : 16.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-opus-5-6' : {
            provider               : 'anthropic',
            inputPerMillion        : 4.00,
            outputPerMillion       : 20.00,
            cacheReadPerMillion    : 0.20,
            cacheWritePerMillion   : 5.00,
            cacheWrite5mPerMillion : 5.00,
            cacheWrite1hPerMillion : 8.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-opus-5-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 4.00,
            outputPerMillion       : 20.00,
            cacheReadPerMillion    : 0.20,
            cacheWritePerMillion   : 5.00,
            cacheWrite5mPerMillion : 5.00,
            cacheWrite1hPerMillion : 8.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-sonnet-5-6' : {
            provider               : 'anthropic',
            inputPerMillion        : 2.00,
            outputPerMillion       : 10.00,
            cacheReadPerMillion    : 0.10,
            cacheWritePerMillion   : 2.50,
            cacheWrite5mPerMillion : 2.50,
            cacheWrite1hPerMillion : 4.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-sonnet-5-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 2.00,
            outputPerMillion       : 10.00,
            cacheReadPerMillion    : 0.10,
            cacheWritePerMillion   : 2.50,
            cacheWrite5mPerMillion : 2.50,
            cacheWrite1hPerMillion : 4.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-haiku-5-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 0.10,
            outputPerMillion       : 0.50,
            cacheReadPerMillion    : 0.01,
            cacheWritePerMillion   : 0.125,
            cacheWrite5mPerMillion : 0.125,
            cacheWrite1hPerMillion : 0.20,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS,
            tiers                  : [
                {
                    upToPromptTokens       : 100_000,
                    inputPerMillion        : 0.10,
                    outputPerMillion       : 0.50,
                    cacheReadPerMillion    : 0.01,
                    cacheWritePerMillion   : 0.125,
                    cacheWrite5mPerMillion : 0.125,
                    cacheWrite1hPerMillion : 0.20
                },
                {
                    upToPromptTokens       : null,
                    inputPerMillion        : 0.50,
                    outputPerMillion       : 2.50,
                    cacheReadPerMillion    : 0.05,
                    cacheWritePerMillion   : 0.625,
                    cacheWrite5mPerMillion : 0.625,
                    cacheWrite1hPerMillion : 1.00
                }
            ]
        },
        'anthropic:claude-opus-4-6' : {
            provider               : 'anthropic',
            inputPerMillion        : 5.00,
            outputPerMillion       : 25.00,
            cacheReadPerMillion    : 0.50,
            cacheWritePerMillion   : 6.25,
            cacheWrite5mPerMillion : 6.25,
            cacheWrite1hPerMillion : 10.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-opus-4-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 5.00,
            outputPerMillion       : 25.00,
            cacheReadPerMillion    : 0.50,
            cacheWritePerMillion   : 6.25,
            cacheWrite5mPerMillion : 6.25,
            cacheWrite1hPerMillion : 10.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-sonnet-4-6' : {
            provider               : 'anthropic',
            inputPerMillion        : 3.00,
            outputPerMillion       : 15.00,
            cacheReadPerMillion    : 0.30,
            cacheWritePerMillion   : 3.75,
            cacheWrite5mPerMillion : 3.75,
            cacheWrite1hPerMillion : 6.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-sonnet-4-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 3.00,
            outputPerMillion       : 15.00,
            cacheReadPerMillion    : 0.30,
            cacheWritePerMillion   : 3.75,
            cacheWrite5mPerMillion : 3.75,
            cacheWrite1hPerMillion : 6.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-haiku-4-5' : {
            provider               : 'anthropic',
            inputPerMillion        : 1.00,
            outputPerMillion       : 5.00,
            cacheReadPerMillion    : 0.10,
            cacheWritePerMillion   : 1.25,
            cacheWrite5mPerMillion : 1.25,
            cacheWrite1hPerMillion : 2.00,
            serviceTierMultipliers : ANTHROPIC_TIER_MULTIPLIERS
        },
        'anthropic:claude-3-7-sonnet-20250219' : {
            provider               : 'anthropic',
            inputPerMillion        : 3.00,
            outputPerMillion       : 15.00,
            cacheReadPerMillion    : 0.30,
            cacheWritePerMillion   : 3.75,
            cacheWrite5mPerMillion : 3.75,
            cacheWrite1hPerMillion : 6.00
        },
        'anthropic:claude-3-5-sonnet-20241022' : {
            provider               : 'anthropic',
            inputPerMillion        : 3.00,
            outputPerMillion       : 15.00,
            cacheReadPerMillion    : 0.30,
            cacheWritePerMillion   : 3.75,
            cacheWrite5mPerMillion : 3.75,
            cacheWrite1hPerMillion : 6.00
        },
        'anthropic:claude-3-5-haiku-20241022' : {
            provider               : 'anthropic',
            inputPerMillion        : 0.80,
            outputPerMillion       : 4.00,
            cacheReadPerMillion    : 0.08,
            cacheWritePerMillion   : 1.00,
            cacheWrite5mPerMillion : 1.00,
            cacheWrite1hPerMillion : 1.60
        },
        'anthropic:claude-3-opus-20240229' : {
            provider               : 'anthropic',
            inputPerMillion        : 15.00,
            outputPerMillion       : 75.00,
            cacheReadPerMillion    : 1.50,
            cacheWritePerMillion   : 18.75,
            cacheWrite5mPerMillion : 18.75,
            cacheWrite1hPerMillion : 30.00
        },

        'gemini:gemini-4-carbon' : {
            provider                : 'gemini',
            inputPerMillion         : 4.00,
            outputPerMillion        : 20.00,
            cacheReadPerMillion     : 0.20,
            cacheWritePerMillion    : 5.00,
            cacheWriteEffectiveFrom : '2027-01-12',
            implicitCacheMinTokens  : 4096,
            serviceTierMultipliers  : GEMINI_TIER_MULTIPLIERS
        },
        'gemini:gemini-4-argon' : {
            provider                : 'gemini',
            inputPerMillion         : 4.00,
            outputPerMillion        : 20.00,
            cacheReadPerMillion     : 0.20,
            cacheWritePerMillion    : 5.00,
            cacheWriteEffectiveFrom : '2027-01-12',
            implicitCacheMinTokens  : 4096,
            serviceTierMultipliers  : GEMINI_TIER_MULTIPLIERS
        },
        'gemini:gemini-4-neon' : {
            provider                : 'gemini',
            inputPerMillion         : 3.00,
            outputPerMillion        : 15.00,
            cacheReadPerMillion     : 0.15,
            cacheWritePerMillion    : 3.75,
            cacheWriteEffectiveFrom : '2027-01-12',
            implicitCacheMinTokens  : 4096,
            serviceTierMultipliers  : GEMINI_TIER_MULTIPLIERS
        },
        'gemini:gemini-4-hydrogen' : {
            provider                : 'gemini',
            inputPerMillion         : 1.50,
            outputPerMillion        : 7.50,
            cacheReadPerMillion     : 0.075,
            cacheWritePerMillion    : 1.875,
            cacheWriteEffectiveFrom : '2027-01-12',
            implicitCacheMinTokens  : 4096,
            serviceTierMultipliers  : GEMINI_TIER_MULTIPLIERS
        },
        'gemini:gemini-3.8-flash' : {
            provider               : 'gemini',
            inputPerMillion        : 1.50,
            outputPerMillion       : 7.50,
            cacheReadPerMillion    : 0.15,
            serviceTierMultipliers : GEMINI_TIER_MULTIPLIERS,
            scheduledRates         : GEMINI_FLASH_SCHEDULED_RATES
        },
        'gemini:gemini-3.6-flash' : {
            provider               : 'gemini',
            inputPerMillion        : 1.50,
            outputPerMillion       : 7.50,
            cacheReadPerMillion    : 0.15,
            serviceTierMultipliers : GEMINI_TIER_MULTIPLIERS,
            scheduledRates         : GEMINI_FLASH_SCHEDULED_RATES
        },
        'gemini:gemini-3.5-flash-lite' : {
            provider               : 'gemini',
            inputPerMillion        : 0.30,
            outputPerMillion       : 2.50,
            cacheReadPerMillion    : 0.03,
            serviceTierMultipliers : GEMINI_TIER_MULTIPLIERS
        },
        'gemini:gemini-decision-1' : {
            provider         : 'gemini',
            inputPerMillion  : 0.10,
            outputPerMillion : 0
        },
        'gemini:gemini-embedding-2' : {
            provider               : 'gemini',
            inputPerMillion        : 0.20,
            outputPerMillion       : 0,
            serviceTierMultipliers : { batch : 0.5 }
        },
        'gemini:gemini-embedding-001' : {
            provider               : 'gemini',
            inputPerMillion        : 0.15,
            outputPerMillion       : 0,
            serviceTierMultipliers : { batch : 0.5 }
        },
        'gemini:gemini-2.0-flash' : {
            provider            : 'gemini',
            inputPerMillion     : 0.10,
            outputPerMillion    : 0.40,
            cacheReadPerMillion : 0.025
        },

        // DeepSeek peak (cache-miss) rates (R52)
        'deepseek:deepseek-flash' : {
            provider            : 'deepseek',
            inputPerMillion     : 0.30,
            outputPerMillion    : 1.20,
            cacheReadPerMillion : 0.006
        },
        'deepseek:deepseek-v4-pro' : {
            provider            : 'deepseek',
            inputPerMillion     : 1.32,
            outputPerMillion    : 3.96,
            cacheReadPerMillion : 0.044
        },
        'deepseek:deepseek-chat' : {
            provider            : 'deepseek',
            inputPerMillion     : 0.27,
            outputPerMillion    : 1.10,
            cacheReadPerMillion : 0.07
        },
        'deepseek:deepseek-reasoner' : {
            provider            : 'deepseek',
            inputPerMillion     : 0.55,
            outputPerMillion    : 2.19,
            cacheReadPerMillion : 0.14
        },

        'mistral:mistral-large-4-0' : {
            provider               : 'mistral',
            inputPerMillion        : 0.70,
            outputPerMillion       : 2.10,
            cacheReadPerMillion    : 0.07,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:mistral-large-latest' : {
            provider               : 'mistral',
            inputPerMillion        : 0.70,
            outputPerMillion       : 2.10,
            cacheReadPerMillion    : 0.07,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:mistral-small-4-0-26-03' : {
            provider               : 'mistral',
            inputPerMillion        : 0.15,
            outputPerMillion       : 0.60,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:mistral-small-latest' : {
            provider               : 'mistral',
            inputPerMillion        : 0.15,
            outputPerMillion       : 0.60,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:codestral-latest' : {
            provider               : 'mistral',
            inputPerMillion        : 0.30,
            outputPerMillion       : 0.90,
            cacheReadPerMillion    : 0.03,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:magistral-medium' : {
            provider               : 'mistral',
            inputPerMillion        : 2.00,
            outputPerMillion       : 5.00,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },
        'mistral:magistral-small' : {
            provider               : 'mistral',
            inputPerMillion        : 0.50,
            outputPerMillion       : 1.50,
            serviceTierMultipliers : MISTRAL_TIER_MULTIPLIERS
        },

        'groq:openai/gpt-oss-120b' : {
            provider            : 'groq',
            inputPerMillion     : 0.15,
            outputPerMillion    : 0.60,
            cacheReadPerMillion : 0.075
        },
        'groq:openai/gpt-oss-20b' : {
            provider            : 'groq',
            inputPerMillion     : 0.075,
            outputPerMillion    : 0.30,
            cacheReadPerMillion : 0.0375
        },
        'groq:openai/gpt-oss-safeguard-20b' : {
            provider            : 'groq',
            inputPerMillion     : 0.075,
            outputPerMillion    : 0.30,
            cacheReadPerMillion : 0.0375
        },
        'groq:qwen/qwen3.8-27b' : {
            provider         : 'groq',
            inputPerMillion  : 0.80,
            outputPerMillion : 4.00
        },
        'groq:llama-3.3-70b-versatile' : {
            provider         : 'groq',
            inputPerMillion  : 0.59,
            outputPerMillion : 0.79
        },

        // Jev (decision model): $0.042 per million input tokens; output tokens are free.
        'typesafe:jev-*' : {
            provider         : 'typesafe',
            inputPerMillion  : 0.042,
            outputPerMillion : 0
        },
        'typesafe:jev-latest' : {
            provider         : 'typesafe',
            inputPerMillion  : 0.042,
            outputPerMillion : 0
        },

        'ollama:*' : {
            provider         : 'ollama',
            free             : true,
            inputPerMillion  : 0,
            outputPerMillion : 0
        }
    };

function expandDefaultAliases( prices: Record<string, ModelPricing> ): Record<string, ModelPricing>
{
    const out: Record<string, ModelPricing> = { ...prices };

    for( const [ key, pricing ] of Object.entries( prices ) )
    {
        const colon = key.indexOf( ':' );

        if( colon > 0 )
        {
            const bare = key.slice( colon + 1 );

            if( !bare.endsWith( '*' ) && out[ bare ] === undefined )
            {
                out[ bare ] = pricing;
            }
        }
    }

    return out;
}

const EXPANDED_DEFAULTS = expandDefaultAliases( DEFAULT_PRICING );

export class PricingRegistry
{
    readonly #prices    = new Map<string, ModelPricing>();
    readonly #redirects = new Map<string, string>( Object.entries( PRICING_MODEL_REDIRECTS ) );
    readonly #listeners = new Set<PricingChangeListener>();

    constructor()
    {
        for( const [ model, pricing ] of Object.entries( EXPANDED_DEFAULTS ) )
        {
            this.#prices.set( model.toLowerCase(), pricing );
        }
    }

    /**
     * Record that requests for `from` are served/billed as `to`.
     * Registers bare and `provider:model` keys, copies pricing from `to` when known,
     * and emits `change` via {@link register}.
     */
    public registerRedirect( from: string, to: string, provider?: string ): void
    {
        const fromBare = bareModelId( from.toLowerCase() );
        const toBare = bareModelId( to.toLowerCase() );

        if( !fromBare || !toBare || fromBare === toBare )
        {
            return;
        }

        const fromProvider = provider?.toLowerCase()
            ?? ( from.includes( ':' ) ? from.slice( 0, from.indexOf( ':' ) ).toLowerCase() : undefined );
        const toProvider = to.includes( ':' ) ? to.slice( 0, to.indexOf( ':' ) ).toLowerCase() : undefined;
        const prov = fromProvider ?? toProvider;

        this.#redirects.set( fromBare, toBare );

        if( prov )
        {
            this.#redirects.set( pricingKey( prov, fromBare ), pricingKey( prov, toBare ) );
        }

        const servedKey = prov ? pricingKey( prov, toBare ) : toBare;
        const servedPricing = this.#prices.get( servedKey )
            ?? this.#prices.get( toBare )
            ?? this.get( toBare );

        if( !servedPricing )
        {
            return;
        }

        this.register( fromBare, servedPricing );

        if( prov )
        {
            this.register( pricingKey( prov, fromBare ), servedPricing );
        }
    }

    public on( event: 'change', listener: PricingChangeListener ): () => void
    {
        this.#listeners.add( listener );

        return () => this.off( event, listener );
    }

    public off( event: 'change', listener: PricingChangeListener ): void
    {
        this.#listeners.delete( listener );
    }

    public register( model: string, pricing: ModelPricing ): void
    {
        const norm = model.toLowerCase();
        const prev = this.#prices.get( norm );

        this.#prices.set( norm, pricing );

        const hasChanged = !prev
            || prev.inputPerMillion !== pricing.inputPerMillion
            || prev.outputPerMillion !== pricing.outputPerMillion
            || prev.cacheReadPerMillion !== pricing.cacheReadPerMillion
            || prev.cacheWritePerMillion !== pricing.cacheWritePerMillion
            || prev.cacheWrite5mPerMillion !== pricing.cacheWrite5mPerMillion
            || prev.cacheWrite1hPerMillion !== pricing.cacheWrite1hPerMillion
            || prev.reasoningPerMillion !== pricing.reasoningPerMillion
            || prev.free !== pricing.free;

        if( hasChanged )
        {
            for( const listener of this.#listeners )
            {
                listener( {
                    model    : norm,
                    previous : prev,
                    current  : pricing
                } );
            }
        }
    }

    public updateMany( prices: Record<string, ModelPricing> | Map<string, ModelPricing> ): void
    {
        const entries = prices instanceof Map ? prices.entries() : Object.entries( prices );

        for( const [ model, pricing ] of entries )
        {
            this.register( model, pricing );
        }
    }

    public getAll(): Record<string, ModelPricing>
    {
        const result: Record<string, ModelPricing> = {};

        for( const [ model, pricing ] of this.#prices.entries() )
        {
            result[ model ] = pricing;
        }

        return result;
    }

    /**
     * Exact name, then longest priced prefix whose remainder is a recognized
     * snapshot/date suffix (R25, R51). Unlisted siblings are not matched.
     * Discontinued ids are remapped via {@link resolvePricingModelId} first.
     */
    public get( model: string ): ModelPricing | undefined
    {
        const norm = resolvePricingModelId( model, this.#redirects );

        if( this.#prices.has( norm ) )
        {
            return this.#prices.get( norm );
        }

        let bestKey: string | undefined;
        let bestPricing: ModelPricing | undefined;

        for( const [ key, pricing ] of this.#prices.entries() )
        {
            if( key.includes( ':' ) && !norm.includes( ':' ) )
            {
                // Prefer bare-model / provider:model handled via resolve().
                continue;
            }

            if( !norm.startsWith( key ) || key.length === 0 )
            {
                continue;
            }

            const remainder = norm.slice( key.length );

            if( !isRecognizedModelSuffix( remainder ) )
            {
                continue;
            }

            if( !bestKey || key.length > bestKey.length )
            {
                bestKey = key;
                bestPricing = pricing;
            }
        }

        return bestPricing;
    }

    public resolve( identity: PricingIdentity ): PricingResolution
    {
        const provider = identity.provider.toLowerCase();
        const requested = identity.model.toLowerCase();
        const redirected = resolvePricingModelId( pricingKey( provider, requested ), this.#redirects );
        const colon = redirected.indexOf( ':' );
        const model = colon >= 0 ? redirected.slice( colon + 1 ) : redirected;
        const customBase = identity.baseUrl !== undefined 
            && identity.baseUrl !== '' 
            && !isDefaultProviderBaseUrl( provider, identity.baseUrl );

        if( provider === 'ollama' && !customBase )
        {
            const free = this.#prices.get( 'ollama:*' ) ?? {
                provider         : 'ollama',
                free             : true,
                inputPerMillion  : 0,
                outputPerMillion : 0
            };

            return { status : 'free', pricing : free, key : 'ollama:*' };
        }

        if( customBase )
        {
            const scoped = `${pricingKey( provider, model )}@${normalizeBaseUrl( identity.baseUrl! )}`;

            if( this.#prices.has( scoped ) )
            {
                const pricing = this.#prices.get( scoped )!;

                return pricing.free 
                    ? { status : 'free', pricing, key : scoped }
                    : { status : 'priced', pricing, key : scoped };
            }

            return { status : 'unpriced', reason : 'custom_base_url' };
        }

        const fullKey = pricingKey( provider, model );

        if( this.#prices.has( fullKey ) )
        {
            const pricing = this.#prices.get( fullKey )!;

            return pricing.free 
                ? { status : 'free', pricing, key : fullKey }
                : { status : 'priced', pricing, key : fullKey };
        }

        // Longest provider-scoped prefix with recognized suffix.
        let bestKey: string | undefined;
        let bestPricing: ModelPricing | undefined;
        const prefix = `${provider}:`;

        for( const [ key, pricing ] of this.#prices.entries() )
        {
            if( !key.startsWith( prefix ) )
            {
                continue;
            }

            const modelKey = key.slice( prefix.length );

            if( modelKey === '*' )
            {
                continue;
            }

            // Trailing `*` is an explicit prefix wildcard (e.g. pinned decision-model versions).
            if( modelKey.endsWith( '*' ) )
            {
                if( model.startsWith( modelKey.slice( 0, -1 ) ) && ( !bestKey || modelKey.length > bestKey.slice( prefix.length ).length ) )
                {
                    bestKey = key;
                    bestPricing = pricing;
                }

                continue;
            }

            if( !model.startsWith( modelKey ) )
            {
                continue;
            }

            const remainder = model.slice( modelKey.length );

            if( !isRecognizedModelSuffix( remainder ) )
            {
                continue;
            }

            if( !bestKey || modelKey.length > ( bestKey.slice( prefix.length ).length ) )
            {
                bestKey = key;
                bestPricing = pricing;
            }
        }

        if( bestPricing && bestKey )
        {
            return bestPricing.free 
                ? { status : 'free', pricing : bestPricing, key : bestKey }
                : { status : 'priced', pricing : bestPricing, key : bestKey };
        }

        // Bare-model fallback for callers that omit provider (legacy calculateSpend).
        const bare = this.get( model );

        if( bare )
        {
            return bare.free 
                ? { status : 'free', pricing : bare, key : model }
                : { status : 'priced', pricing : bare, key : model };
        }

        return { status : 'unpriced', reason : 'unknown_model' };
    }
}

export interface LocalPricingRegistryOptions
{
    initialPricing?    : Record<string, ModelPricing>
    updater?           : PricingUpdater
    refreshIntervalMs? : number
    autoStart?         : boolean
    onError?           : ( error: unknown ) => void
}

export class LocalPricingRegistry extends PricingRegistry
{
    #updater?           : PricingUpdater;
    #refreshTimer?      : NodeJS.Timeout;
    #refreshIntervalMs? : number;
    readonly #onError?  : ( error: unknown ) => void;

    constructor( options: LocalPricingRegistryOptions = {} )
    {
        super();

        if( options.initialPricing )
        {
            this.updateMany( options.initialPricing );
        }

        this.#updater = options.updater;
        this.#onError = options.onError;
        this.#refreshIntervalMs = options.refreshIntervalMs;

        if( options.autoStart && this.#refreshIntervalMs && this.#refreshIntervalMs > 0 )
        {
            this.startAutoRefresh( this.#refreshIntervalMs );
        }
    }

    public setUpstreamUpdater( updater: PricingUpdater ): void
    {
        this.#updater = updater;
    }

    public update( model: string, pricing: ModelPricing ): void
    {
        this.register( model, pricing );
    }

    public async refresh(): Promise<void>
    {
        if( !this.#updater ){return;}

        try
        {
            const updated = await this.#updater();

            if( updated )
            {
                this.updateMany( updated );
            }
        }
        catch( error: unknown )
        {
            if( this.#onError )
            {
                this.#onError( error );
            }
            else
            {
                throw error;
            }
        }
    }

    public startAutoRefresh( intervalMs?: number ): void
    {
        this.stopAutoRefresh();

        const ms = intervalMs ?? this.#refreshIntervalMs;

        if( !ms || ms <= 0 )
        {
            throw new Error( 'A positive refreshIntervalMs is required to start auto-refresh' );
        }

        this.#refreshIntervalMs = ms;

        this.#refreshTimer = setInterval( () => 
        {
            this.refresh().catch( ( err ) => 
            {
                if( this.#onError ){this.#onError( err );}
            } );
        }, ms );

        if( typeof this.#refreshTimer?.unref === 'function' )
        {
            this.#refreshTimer.unref();
        }
    }

    public stopAutoRefresh(): void
    {
        if( this.#refreshTimer )
        {
            clearInterval( this.#refreshTimer );
            this.#refreshTimer = undefined;
        }
    }
}

export const defaultPricingRegistry = new PricingRegistry();
