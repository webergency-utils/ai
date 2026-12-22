import { BaseTransport } from './base.js';
import type { ModelConfig, ModelRequest } from '../core/types.js';
import type { 
    ChoiceQuestion, 
    DecisionAnswers, 
    DecisionInputLimits, 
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
    value?         : number
    probability?   : number
    confidence?    : number
    probabilities? : Record<string, number> | number[]
}

interface WireUsageMetadata
{
    promptTokenCount? : number
    totalTokenCount?  : number
    [key: string]     : unknown
}

interface WireResponse
{
    model?         : string
    modelVersion?  : string
    answers?       : Record<string, WireAnswer>
    usageMetadata? : WireUsageMetadata
}

export interface GeminiDecisionConfig extends Omit<ModelConfig, 'provider' | 'model'>
{
    provider?    : string
    /** A Gemini decision model id; defaults to `gemini-decision-1`. */
    model?       : string
    /** Optional local input limit pre-check. */
    inputLimits? : DecisionInputLimits | false
}

/** Translates a library question to Gemini `:decide` wire format. */
export function toGeminiDecisionQuestion( question: DecisionQuestion ): WireQuestion
{
    if( question.type === 'choice' )
    {
        return {
            type    : 'choice',
            ...( question.instructions !== undefined ? { instructions : question.instructions } : {} ),
            options : question.options.map( ( option ) => 
            {
                return option.description !== undefined
                    ? { label : option.label, description : option.description }
                    : { label : option.label };
            } )
        };
    }

    if( question.type === 'score' )
    {
        return {
            type   : 'score',
            ...( question.instructions !== undefined ? { instructions : question.instructions } : {} ),
            levels : [ ...question.levels ]
        };
    }

    return {
        type : 'yesNo',
        ...( question.instructions !== undefined ? { instructions : question.instructions } : {} ),
        ...( question.yes !== undefined ? { yes : question.yes } : {} ),
        ...( question.no !== undefined ? { no : question.no } : {} )
    };
}

/**
 * Native HTTP adapter for Gemini's `:decide` endpoint (`POST /models/{model}:decide`).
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
        const body =
            {
                input     : request.input,
                questions : Object.fromEntries( names.map( ( name ) => {return [ name, toGeminiDecisionQuestion( request.questions[ name ] ) ];} ) )
            };

        let response: Response;

        try
        {
            response = await this.request( {
                url  : `${this.#baseUrl}/models/${this.model}:decide`,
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
        const answers = this.#parseAnswers( request.questions, data );
        const usageMetadata = data.usageMetadata;
        const hasPrompt = typeof usageMetadata?.promptTokenCount === 'number' && Number.isFinite( usageMetadata.promptTokenCount );
        const hasTotal = typeof usageMetadata?.totalTokenCount === 'number' && Number.isFinite( usageMetadata.totalTokenCount );
        const usageFields = hasPrompt || hasTotal
            ? {
                usage : {
                    promptTokens     : hasPrompt ? usageMetadata!.promptTokenCount! : usageMetadata!.totalTokenCount!,
                    completionTokens : 0,
                    totalTokens      : hasTotal ? usageMetadata!.totalTokenCount! : usageMetadata!.promptTokenCount!,
                    raw              : usageMetadata as Record<string, unknown>
                }
            }
            : { usageMissing : true as const };

        return {
            answers,
            calibrated : true,
            model      : data.modelVersion ?? data.model ?? this.model,
            raw        : data,
            ...usageFields
        };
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
        if( wire.type !== undefined && wire.type !== question.type )
        {
            throw new ProviderError( this.provider, `Answer '${name}' has type '${String( wire.type )}', expected '${question.type}'`, 502, wire );
        }

        if( question.type === 'yesNo' )
        {
            const rawProb = wire.probability !== undefined ? wire.probability : wire.value;

            return buildYesNoAnswer( toProbability( this.provider, `Answer '${name}' probability`, rawProb ) );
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
