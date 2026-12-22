import { Agent } from '../agent/agent.js';
import { question, type DecisionModel } from '../core/decision.js';
import { CancelledError, InvalidInputError } from '../core/error.js';
import type { LanguageModel } from '../core/protocol.js';
import { toJsonSchema, validateSchema } from '../core/schema.js';
import type { ChatMessage } from '../core/types.js';
import type { SpendTracker } from '../spend/tracker.js';

export type EvalCase<TInput = string, TExpected = string> =
    {
        id        : string
        input     : TInput
        expected? : TExpected
        metadata? : Record<string, unknown>
    };

export type EvalScore =
    {
        name    : string
        score   : number
        passed  : boolean
        reason? : string
    };

export interface EvalScorerContext<TOutput = string, TExpected = string>
{
    input     : unknown
    output    : TOutput
    expected? : TExpected
    metadata? : Record<string, unknown>
}

export interface EvalScorer<TOutput = string, TExpected = string>
{
    name : string
    score( ctx: EvalScorerContext<TOutput, TExpected> ): Promise<EvalScore> | EvalScore
}

export interface EvalCaseResult<TOutput = string>
{
    id        : string
    passed    : boolean
    scores    : EvalScore[]
    latencyMs : number
    output?   : TOutput
    error?    : string
}

export interface EvalAssertions
{
    minPassRate?      : number
    maxTotalSpendUSD? : number
    maxP95LatencyMs?  : number
}

export interface EvalTargetContext
{
    caseId    : string
    signal?   : AbortSignal
    metadata? : Record<string, unknown>
}

export type EvalTargetFn<TInput = string, TOutput = string> = ( input: TInput, ctx: EvalTargetContext ) => Promise<TOutput> | TOutput;

export type EvalTarget<TInput = string, TOutput = string> = Agent | LanguageModel | EvalTargetFn<TInput, TOutput>;

export interface RunEvalOptions<TInput = string, TOutput = string, TExpected = string>
{
    cases        : EvalCase<TInput, TExpected>[]
    target       : EvalTarget<TInput, TOutput>
    scorers      : EvalScorer<TOutput, TExpected>[]
    concurrency? : number
    tracker?     : SpendTracker
    signal?      : AbortSignal
    assertions?  : EvalAssertions
}

export interface EvalReport<TOutput = string>
{
    results           : EvalCaseResult<TOutput>[]
    totalCases        : number
    passedCases       : number
    failedCases       : number
    passRate          : number
    meanScore         : number
    avgLatencyMs      : number
    p95LatencyMs      : number
    totalSpendUSD     : number
    assertionFailures : string[]
    passed            : boolean
}

export interface ExactMatchScorerOptions
{
    caseSensitive? : boolean
    trim?          : boolean
}

export interface ContainsScorerOptions
{
    caseSensitive? : boolean
}

export interface DecisionScorerRubric
{
    name?      : string
    question   : string
    threshold? : number
}

export function exactMatchScorer( options: ExactMatchScorerOptions = {} ): EvalScorer<string, string>
{
    const caseSensitive = options.caseSensitive ?? true;
    const trim = options.trim ?? true;

    return {
        name : 'exact_match',
        score( ctx: EvalScorerContext<string, string> ): EvalScore
        {
            if( ctx.expected === undefined )
            {
                return {
                    name   : 'exact_match',
                    score  : 0,
                    passed : false,
                    reason : 'No expected value provided'
                };
            }

            let actual = ctx.output;
            let expected = ctx.expected;

            if( trim )
            {
                actual = actual.trim();
                expected = expected.trim();
            }

            if( !caseSensitive )
            {
                actual = actual.toLowerCase();
                expected = expected.toLowerCase();
            }

            const matched = actual === expected;

            return {
                name   : 'exact_match',
                score  : matched ? 1 : 0,
                passed : matched,
                ...( matched ? {} : { reason : `Expected "${ctx.expected}", got "${ctx.output}"` } )
            };
        }
    };
}

export function containsScorer( options: ContainsScorerOptions = {} ): EvalScorer<string, string>
{
    const caseSensitive = options.caseSensitive ?? true;

    return {
        name : 'contains',
        score( ctx: EvalScorerContext<string, string> ): EvalScore
        {
            if( ctx.expected === undefined )
            {
                return {
                    name   : 'contains',
                    score  : 0,
                    passed : false,
                    reason : 'No expected value provided'
                };
            }

            const haystack = caseSensitive ? ctx.output : ctx.output.toLowerCase();
            const needle = caseSensitive ? ctx.expected : ctx.expected.toLowerCase();
            const matched = haystack.includes( needle );

            return {
                name   : 'contains',
                score  : matched ? 1 : 0,
                passed : matched,
                ...( matched ? {} : { reason : `Output does not contain "${ctx.expected}"` } )
            };
        }
    };
}

export function schemaScorer<TOutput = unknown>( jsonSchema: Record<string, unknown> ): EvalScorer<TOutput, unknown>
{
    const normalizedSchema = toJsonSchema( jsonSchema );

    return {
        name : 'schema',
        score( ctx: EvalScorerContext<TOutput, unknown> ): EvalScore
        {
            let value: unknown = ctx.output;

            if( typeof value === 'string' && normalizedSchema.type !== 'string' )
            {
                try
                {
                    value = JSON.parse( value );
                }
                catch( err )
                {
                    const message = err instanceof Error ? err.message : String( err );

                    return {
                        name   : 'schema',
                        score  : 0,
                        passed : false,
                        reason : `Invalid JSON output: ${message}`
                    };
                }
            }

            const result = validateSchema( normalizedSchema, value, 'relaxed' );

            if( result.success )
            {
                return {
                    name   : 'schema',
                    score  : 1,
                    passed : true
                };
            }

            const detail = ( result.errors ?? [] )
                .map( ( err ) => {return `${err.path || '(root)'}: ${err.error}`;} )
                .join( '; ' );

            return {
                name   : 'schema',
                score  : 0,
                passed : false,
                reason : `Schema validation failed: ${detail}`
            };
        }
    };
}

export function decisionScorer<TOutput = unknown>( decisionModel: DecisionModel, rubric: DecisionScorerRubric ): EvalScorer<TOutput, unknown>
{
    const name = rubric.name ?? 'decision';
    const threshold = rubric.threshold ?? 0.5;

    return {
        name,
        async score( ctx: EvalScorerContext<TOutput, unknown> ): Promise<EvalScore>
        {
            const inputPayload: Record<string, unknown> =
                {
                    input  : ctx.input,
                    output : ctx.output,
                    ...( ctx.expected !== undefined ? { expected : ctx.expected } : {} )
                };

            const response = await decisionModel.decide( {
                input : inputPayload,
                questions :
                    {
                        rubric : question.yesNo( { instructions : rubric.question } )
                    }
            } );

            const probability = response.answers.rubric.probability;
            const passed = probability >= threshold;

            return {
                name,
                score : probability,
                passed,
                ...( passed ? {} : { reason : `Probability ${probability.toFixed( 3 )} below threshold ${threshold}` } )
            };
        }
    };
}

function isChatMessageArray( value: unknown ): value is ChatMessage[]
{
    return Array.isArray( value ) && value.every( ( item ) => {return typeof item === 'object' && item !== null && 'role' in item && 'content' in item;} );
}

function toPromptInput( input: unknown ): string | ChatMessage[]
{
    if( typeof input === 'string' || isChatMessageArray( input ) )
    {
        return input;
    }

    return JSON.stringify( input );
}

async function invokeTarget<TInput, TOutput>(
    target: EvalTarget<TInput, TOutput>,
    input: TInput,
    ctx: EvalTargetContext
): Promise<TOutput>
{
    if( typeof target === 'function' )
    {
        return await target( input, ctx );
    }

    const promptInput = toPromptInput( input );

    if( target instanceof Agent )
    {
        const result = await target.run( promptInput, { signal : ctx.signal } );

        return ( result.output !== undefined ? result.output : result.text ) as TOutput;
    }

    const messages: ChatMessage[] = Array.isArray( promptInput )
        ? promptInput
        : [ { role : 'user', content : promptInput } ];

    const response = await target.generate( { messages, signal : ctx.signal } );

    return ( response.structured !== undefined ? response.structured : response.content ) as TOutput;
}

function computeP95( latencies: number[] ): number
{
    if( latencies.length === 0 ){return 0;}

    const sorted = [ ...latencies ].sort( ( a, b ) => {return a - b;} );
    const index = Math.min( sorted.length - 1, Math.max( 0, Math.ceil( sorted.length * 0.95 ) - 1 ) );

    return sorted[ index ]!;
}

function evaluateAssertions(
    assertions: EvalAssertions | undefined,
    passRate: number,
    totalSpendUSD: number,
    p95LatencyMs: number
): string[]
{
    if( !assertions ){return [];}

    const failures: string[] = [];

    if( assertions.minPassRate !== undefined && passRate < assertions.minPassRate )
    {
        failures.push( `passRate ${passRate.toFixed( 3 )} is below minPassRate ${assertions.minPassRate}` );
    }

    if( assertions.maxTotalSpendUSD !== undefined && totalSpendUSD > assertions.maxTotalSpendUSD )
    {
        failures.push( `totalSpendUSD ${totalSpendUSD.toFixed( 6 )} exceeds maxTotalSpendUSD ${assertions.maxTotalSpendUSD}` );
    }

    if( assertions.maxP95LatencyMs !== undefined && p95LatencyMs > assertions.maxP95LatencyMs )
    {
        failures.push( `p95LatencyMs ${p95LatencyMs.toFixed( 2 )} exceeds maxP95LatencyMs ${assertions.maxP95LatencyMs}` );
    }

    return failures;
}

export async function runEval<TInput = string, TOutput = string, TExpected = string>(
    options: RunEvalOptions<TInput, TOutput, TExpected>
): Promise<EvalReport<TOutput>>
{
    const concurrency = options.concurrency ?? 1;

    if( !Number.isInteger( concurrency ) || concurrency < 1 )
    {
        throw new InvalidInputError( `runEval concurrency must be an integer >= 1, got ${String( options.concurrency )}` );
    }

    const { cases, target, scorers, tracker, signal, assertions } = options;
    const spendBefore = tracker ? tracker.totalSpendUSD : 0;
    const results: EvalCaseResult<TOutput>[] = new Array( cases.length );
    let nextIndex = 0;

    const worker = async (): Promise<void> =>
    {
        while( true )
        {
            if( signal?.aborted )
            {
                throw signal.reason instanceof Error
                    ? signal.reason
                    : new CancelledError( 'Eval aborted', signal.reason );
            }

            const i = nextIndex++;

            if( i >= cases.length ){return;}

            const evalCase = cases[ i ]!;
            const start = performance.now();

            try
            {
                const output = await invokeTarget( target, evalCase.input, {
                    caseId   : evalCase.id,
                    signal,
                    metadata : evalCase.metadata
                } );

                const scores: EvalScore[] = [];

                for( const scorer of scorers )
                {
                    scores.push( await scorer.score( {
                        input    : evalCase.input,
                        output,
                        expected : evalCase.expected,
                        metadata : evalCase.metadata
                    } ) );
                }

                const latencyMs = performance.now() - start;
                const passed = scores.every( ( s ) => {return s.passed;} );

                results[ i ] =
                    {
                        id : evalCase.id,
                        passed,
                        scores,
                        latencyMs,
                        output
                    };
            }
            catch( err )
            {
                if( signal?.aborted )
                {
                    throw err;
                }

                const latencyMs = performance.now() - start;

                results[ i ] =
                    {
                        id     : evalCase.id,
                        passed : false,
                        scores : [],
                        latencyMs,
                        error  : err instanceof Error ? err.message : String( err )
                    };
            }
        }
    };

    const workerCount = Math.min( concurrency, Math.max( 1, cases.length ) );
    const workers: Promise<void>[] = [];

    for( let w = 0; w < workerCount; w++ )
    {
        workers.push( worker() );
    }

    await Promise.all( workers );

    const totalCases = results.length;
    const passedCases = results.filter( ( r ) => {return r.passed;} ).length;
    const failedCases = totalCases - passedCases;
    const passRate = totalCases === 0 ? 0 : passedCases / totalCases;
    const caseMeans = results.map( ( r ) =>
    {
        if( r.scores.length === 0 ){return 0;}

        return r.scores.reduce( ( sum, s ) => {return sum + s.score;}, 0 ) / r.scores.length;
    } );
    const meanScore = totalCases === 0 ? 0 : caseMeans.reduce( ( sum, v ) => {return sum + v;}, 0 ) / totalCases;
    const latencies = results.map( ( r ) => {return r.latencyMs;} );
    const avgLatencyMs = totalCases === 0 ? 0 : latencies.reduce( ( sum, v ) => {return sum + v;}, 0 ) / totalCases;
    const p95LatencyMs = computeP95( latencies );
    const totalSpendUSD = tracker ? tracker.totalSpendUSD - spendBefore : 0;
    const assertionFailures = evaluateAssertions( assertions, passRate, totalSpendUSD, p95LatencyMs );

    return {
        results,
        totalCases,
        passedCases,
        failedCases,
        passRate,
        meanScore,
        avgLatencyMs,
        p95LatencyMs,
        totalSpendUSD,
        assertionFailures,
        passed : assertionFailures.length === 0
    };
}
