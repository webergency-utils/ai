import { BaseTransport } from './base.js';
import type { ModelConfig, ModelRequest } from '../core/types.js';
import type { 
    ChoiceQuestion, 
    DecisionAnswers, 
    DecisionInputLimits, 
    DecisionInstructions,
    DecisionModel, 
    DecisionQuestion, 
    DecisionQuestions, 
    DecisionRequest, 
    DecisionResponse 
} from '../core/decision.js';
import { 
    assertDecisionInputLimit, 
    assertDecisionRequest, 
    buildChoiceAnswer, 
    buildScoreAnswer, 
    buildYesNoAnswer, 
    toProbability 
} from '../core/decision.js';
import { InputLimitError, ProviderError } from '../core/error.js';

export const GEMINI_DECISION_PROVIDER = 'gemini';
export const GEMINI_DECISION_DEFAULT_MODEL = 'gemini-decision-1';
export const GEMINI_DECISION_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

type WireQuestion = Record<string, unknown>;

interface WireAnswer
{
    type?          : string
    choice?        : string
    score?         : number
    noul?          : number
    value?         : number
    probability?   : number
    confidence?    : number
    probabilities? : Record<string, number> | number[]
}

interface WireUsage
{
    total_input_tokens?   : number
    total_output_tokens?  : number
    total_thought_tokens? : number
    total_cached_tokens?  : number
    total_tokens?         : number
    [key: string]         : unknown
}

interface WireUsageMetadata
{
    promptTokenCount? : number
    totalTokenCount?  : number
    [key: string]     : unknown
}

interface WirePromptFeedback
{
    block_reason? : string
    [key: string] : unknown
}

interface WireResponse
{
    model?           : string
    modelVersion?    : string
    answers?         : Record<string, WireAnswer>
    usage?           : WireUsage
    usageMetadata?   : WireUsageMetadata
    prompt_feedback? : WirePromptFeedback
}

export interface GeminiDecisionConfig extends Omit<ModelConfig, 'provider' | 'model'>
{
    provider?    : string
    /** A Gemini decision model id; defaults to `gemini-decision-1`. */
    model?       : string
    /** Optional local input limit pre-check. */
    inputLimits? : DecisionInputLimits | false
}

function toInstructionText( value: DecisionInstructions | null | undefined, fallback: string ): string
{
    if( typeof value === 'string' && value.length > 0 )
    {
        return value;
    }

    if( value !== undefined && value !== null && typeof value === 'object' )
    {
        return JSON.stringify( value );
    }

    return fallback;
}

/** Translates a library question to Gemini Decisions API (`POST /v1beta/decisions`) wire format. */
export function toGeminiDecisionQuestion( question: DecisionQuestion ): WireQuestion
{
    if( question.type === 'choice' )
    {
        return {
            type         : 'choice',
            instructions : toInstructionText( question.instructions, 'Choose the best matching option.' ),
            criteria     : Object.fromEntries(
                question.options.map( ( option ) =>
                {
                    return [
                        option.label,
                        option.description !== undefined ? toInstructionText( option.description, '' ) : ''
                    ];
                } )
            )
        };
    }

    if( question.type === 'score' )
    {
        return {
            type         : 'score',
            instructions : toInstructionText( question.instructions, 'Score the input according to the rubric levels.' ),
            criteria     : question.levels.map( ( level ) => {return level === null ? '' : toInstructionText( level, '' );} )
        };
    }

    const criteria: Record<string, string> = {};

    if( question.yes !== undefined )
    {
        criteria.true_description = toInstructionText( question.yes, '' );
    }

    if( question.no !== undefined )
    {
        criteria.false_description = toInstructionText( question.no, '' );
    }

    return {
        type         : 'noul',
        instructions : toInstructionText( question.instructions, 'Evaluate whether the statement is true or false.' ),
        ...( Object.keys( criteria ).length > 0 ? { criteria } : {} )
    };
}

/**
 * Native HTTP adapter for Gemini's Decisions API (`POST /v1beta/decisions`).
 * Reuses the shared transport, so cancellation, timeouts, and retries match chat calls.
 */
export class GeminiDecisionAdapter extends BaseTransport implements DecisionModel
{
    readonly #baseUrl : string;
    readonly #limits  : DecisionInputLimits | false;

    constructor( config: GeminiDecisionConfig = {} )
    {
        super( {
            ...config,
            provider : config.provider || GEMINI_DECISION_PROVIDER,
            model    : config.model || GEMINI_DECISION_DEFAULT_MODEL
        } );
        const rawBase = config.baseUrl ?? GEMINI_DECISION_DEFAULT_BASE_URL;
        let end = rawBase.length;

        while( end > 0 && rawBase.charCodeAt( end - 1 ) === 47 /* '/' */ )
        {
            end -= 1;
        }

        this.#baseUrl = rawBase.slice( 0, end );
        this.#limits = config.inputLimits ?? false;
    }

    public async decide<Q extends DecisionQuestions>( request: DecisionRequest<Q> ): Promise<DecisionResponse<Q>>
    {
        assertDecisionRequest( request );

        if( this.#limits )
        {
            assertDecisionInputLimit( this.provider, request, this.#limits );
        }

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );

        if( !apiKey )
        {
            throw new ProviderError( this.provider, 'Missing API key: pass apiKey or set GEMINI_API_KEY', 401 );
        }

        const names = Object.keys( request.questions );
        const input = typeof request.input === 'string' ? request.input : JSON.stringify( request.input );
        const body =
            {
                model     : this.model,
                input,
                questions : Object.fromEntries( names.map( ( name ) => {return [ name, toGeminiDecisionQuestion( request.questions[ name ] ) ];} ) )
            };

        let response: Response;

        try
        {
            response = await this.request( {
                url  : `${this.#baseUrl}/decisions`,
                init : {
                    method  : 'POST',
                    headers : {
                        'Content-Type'   : 'application/json',
                        'x-goog-api-key' : apiKey
                    },
                    body : JSON.stringify( body )
                },
                ...this.resolveTransportOptions( request as unknown as ModelRequest )
            } );
        }
        catch( error )
        {
            if( error instanceof ProviderError && error.statusCode === 413 )
            {
                throw new InputLimitError( this.provider, 'server rejected the request as too large', undefined, undefined, error.details );
            }

            throw error;
        }

        const data = await response.json() as WireResponse;

        if( data?.prompt_feedback?.block_reason )
        {
            throw new ProviderError( this.provider, `Decision request blocked: ${data.prompt_feedback.block_reason}`, 400, data );
        }

        const answers = this.#parseAnswers( request.questions, data );
        const usageFields = this.#parseUsage( data );

        return {
            answers,
            calibrated : true,
            model      : data.modelVersion ?? data.model ?? this.model,
            raw        : data,
            ...usageFields
        };
    }

    #parseUsage( data: WireResponse ): Pick<DecisionResponse, 'usage' | 'usageMissing'>
    {
        const rawUsage = data.usage;

        if( rawUsage && typeof rawUsage === 'object' )
        {
            const hasInput = typeof rawUsage.total_input_tokens === 'number' && Number.isFinite( rawUsage.total_input_tokens );
            const hasOutput = typeof rawUsage.total_output_tokens === 'number' && Number.isFinite( rawUsage.total_output_tokens );
            const hasTotal = typeof rawUsage.total_tokens === 'number' && Number.isFinite( rawUsage.total_tokens );

            if( hasInput || hasOutput || hasTotal )
            {
                const promptTokens = hasInput ? rawUsage.total_input_tokens! : ( hasTotal ? rawUsage.total_tokens! : 0 );
                const completionTokens = hasOutput ? rawUsage.total_output_tokens! : 0;
                const totalTokens = hasTotal ? rawUsage.total_tokens! : promptTokens + completionTokens;
                const thoughts = Number( rawUsage.total_thought_tokens ?? 0 );

                return {
                    usage : {
                        promptTokens,
                        completionTokens,
                        totalTokens,
                        ...( Number.isFinite( thoughts ) && thoughts > 0 ? { reasoningTokens : thoughts } : {} ),
                        ...( typeof rawUsage.total_cached_tokens === 'number' && Number.isFinite( rawUsage.total_cached_tokens )
                            ? { cachedPromptReadTokens : rawUsage.total_cached_tokens }
                            : {} ),
                        promptTokensInclusiveOfCacheRead  : true,
                        promptTokensInclusiveOfCacheWrite : true,
                        raw                               : rawUsage as Record<string, unknown>
                    }
                };
            }
        }

        const usageMetadata = data.usageMetadata;
        const hasPrompt = typeof usageMetadata?.promptTokenCount === 'number' && Number.isFinite( usageMetadata.promptTokenCount );
        const hasTotal = typeof usageMetadata?.totalTokenCount === 'number' && Number.isFinite( usageMetadata.totalTokenCount );

        if( hasPrompt || hasTotal )
        {
            return {
                usage : {
                    promptTokens     : hasPrompt ? usageMetadata!.promptTokenCount! : usageMetadata!.totalTokenCount!,
                    completionTokens : 0,
                    totalTokens      : hasTotal ? usageMetadata!.totalTokenCount! : usageMetadata!.promptTokenCount!,
                    raw              : usageMetadata as Record<string, unknown>
                }
            };
        }

        return { usageMissing : true as const };
    }

    #parseAnswers<Q extends DecisionQuestions>( questions: Q, data: WireResponse ): DecisionAnswers<Q>
    {
        if( !data || typeof data.answers !== 'object' || data.answers === null )
        {
            throw new ProviderError( this.provider, 'Response has no answers object', 502, data );
        }

        const out: Record<string, unknown> = {};

        for( const [ name, question ] of Object.entries( questions ) )
        {
            const wire = data.answers[ name ];

            if( !wire || typeof wire !== 'object' )
            {
                throw new ProviderError( this.provider, `Response has no answer for question '${name}'`, 502, data );
            }

            out[ name ] = this.#parseAnswer( name, question, wire );
        }

        return out as DecisionAnswers<Q>;
    }

    #parseAnswer( name: string, question: DecisionQuestion, wire: WireAnswer ): unknown
    {
        if( question.type === 'yesNo' )
        {
            if( wire.type !== undefined && wire.type !== 'noul' && wire.type !== 'yesNo' )
            {
                throw new ProviderError( this.provider, `Answer '${name}' has type '${String( wire.type )}', expected 'noul'`, 502, wire );
            }

            const rawProb = wire.noul !== undefined
                ? wire.noul
                : ( wire.probability !== undefined ? wire.probability : wire.value );

            return buildYesNoAnswer( toProbability( this.provider, `Answer '${name}' probability`, rawProb ) );
        }

        if( wire.type !== undefined && wire.type !== question.type )
        {
            throw new ProviderError( this.provider, `Answer '${name}' has type '${String( wire.type )}', expected '${question.type}'`, 502, wire );
        }

        const probabilities = wire.probabilities;

        if( !probabilities || typeof probabilities !== 'object' )
        {
            throw new ProviderError( this.provider, `Answer '${name}' has no probabilities`, 502, wire );
        }

        if( question.type === 'choice' )
        {
            return this.#parseChoice( name, question, wire, probabilities );
        }

        const vector = question.levels.map( ( _level, index ) => 
        {
            const rawProb = Array.isArray( probabilities ) ? probabilities[ index ] : probabilities[ String( index ) ];

            return toProbability( this.provider, `Answer '${name}' level ${index} probability`, rawProb );
        } );

        const confidence = wire.confidence !== undefined
            ? toProbability( this.provider, `Answer '${name}' confidence`, wire.confidence )
            : Math.max( ...vector );

        if( wire.score !== undefined && ( typeof wire.score !== 'number' || !Number.isFinite( wire.score ) ) )
        {
            throw new ProviderError( this.provider, `Answer '${name}' has no numeric score`, 502, wire );
        }

        return buildScoreAnswer( vector, confidence, wire.score );
    }

    #parseChoice( 
        name: string, 
        question: ChoiceQuestion, 
        wire: WireAnswer, 
        probabilities: Record<string, number> | number[] 
    ): unknown
    {
        if( Array.isArray( probabilities ) )
        {
            throw new ProviderError( this.provider, `Answer '${name}' probabilities must be an object keyed by label`, 502, wire );
        }

        const labels = question.options.map( ( option ) => {return option.label;} );

        if( wire.choice !== undefined && ( typeof wire.choice !== 'string' || !labels.includes( wire.choice ) ) )
        {
            throw new ProviderError( this.provider, `Answer '${name}' chose '${String( wire.choice )}', which is not a declared label`, 502, wire );
        }

        const vector = labels.map( ( label ) => 
        {
            return toProbability( this.provider, `Answer '${name}' probability for '${label}'`, probabilities[ label ] );
        } );

        const confidence = wire.confidence !== undefined
            ? toProbability( this.provider, `Answer '${name}' confidence`, wire.confidence )
            : Math.max( ...vector );

        return buildChoiceAnswer( question, vector, confidence, wire.choice );
    }
}

export function createGeminiDecisionModel( config: ModelConfig ): GeminiDecisionAdapter
{
    return new GeminiDecisionAdapter( config );
}
