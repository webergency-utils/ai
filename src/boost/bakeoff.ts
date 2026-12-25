import { question } from '../core/decision.js';
import { InvalidInputError } from '../core/error.js';
import type { ChatMessage } from '../core/types.js';
import { Agent } from '../agent/agent.js';
import type { BakeoffCandidate, BakeoffCandidateOutcome, BakeoffOptions, BakeoffResult } from './types.js';

function isAgent( value: unknown ): value is Agent
{
    return value instanceof Agent;
}

function toMessages( input: string | ChatMessage[] ): ChatMessage[]
{
    return typeof input === 'string'
        ? [ { role : 'user', content : input } ]
        : input;
}

async function runCandidate(
    candidate: BakeoffCandidate,
    input: string | ChatMessage[],
    signal?: AbortSignal
): Promise<BakeoffCandidateOutcome>
{
    try
    {
        if( candidate.agent )
        {
            const res = await candidate.agent.run( input, {
                agentId : candidate.id,
                ...( signal ? { signal } : {} )
            } );

            return {
                id       : candidate.id,
                ok       : true,
                text     : res.text,
                spendUSD : res.spendUSD,
                result   : res
            };
        }

        if( !candidate.model )
        {
            throw new InvalidInputError( `Bakeoff candidate '${candidate.id}' requires either model or agent` );
        }

        const resp = await candidate.model.generate( {
            messages     : toMessages( input ),
            systemPrompt : candidate.prompt,
            temperature  : candidate.temperature,
            signal
        } );

        return {
            id       : candidate.id,
            ok       : true,
            text     : resp.content,
            spendUSD : 0
        };
    }
    catch( err: unknown )
    {
        return {
            id       : candidate.id,
            ok       : false,
            text     : '',
            spendUSD : 0,
            error    : err
        };
    }
}

async function runWithConcurrency<T, R>(
    items: T[],
    limit: number,
    worker: ( item: T ) => Promise<R>
): Promise<R[]>
{
    const results: R[] = new Array( items.length );
    let nextIndex = 0;
    const workers = Array.from( { length : Math.min( Math.max( 1, limit ), items.length ) }, async () =>
    {
        for( ;; )
        {
            const idx = nextIndex++;

            if( idx >= items.length ){break;}

            results[ idx ] = await worker( items[ idx ]! );
        }
    } );

    await Promise.all( workers );

    return results;
}

export async function runBakeoff( options: BakeoffOptions ): Promise<BakeoffResult>
{
    if( options.candidates.length === 0 )
    {
        throw new InvalidInputError( 'runBakeoff requires at least one candidate' );
    }

    const concurrency = options.concurrency ?? options.candidates.length;
    const outcomes = await runWithConcurrency(
        options.candidates,
        concurrency,
        ( candidate ) => {return runCandidate( candidate, options.input, options.signal );}
    );

    const succeeded = outcomes.filter( ( o ) => {return o.ok;} );
    let winner: BakeoffCandidateOutcome | null = succeeded[ 0 ] ?? null;
    let totalSpendUSD = outcomes.reduce( ( sum, o ) => {return sum + o.spendUSD;}, 0 );

    if( options.judge && succeeded.length > 0 )
    {
        if( 'scorer' in options.judge )
        {
            for( const item of succeeded )
            {
                const scored = await options.judge.scorer( item, options.input );

                if( typeof scored === 'number' )
                {
                    item.score = scored;
                }
                else
                {
                    item.score = scored.score;
                    item.rationale = scored.rationale;
                }
            }
        }
        else if( 'decisionModel' in options.judge )
        {
            const judgeModel = options.judge.decisionModel;
            const rubric = options.judge.rubric;

            for( const item of succeeded )
            {
                const res = await judgeModel.decide( {
                    input     : item.text,
                    questions : {
                        quality : question.score( [ '0', '1', '2', '3', '4' ], { instructions : rubric } )
                    }
                } );

                item.score = res.answers.quality.value / 4;
            }
        }
        else
        {
            const rubricBlock = succeeded.map( ( c ) => {return `--- Candidate '${c.id}' ---\n${c.text}`;} ).join( '\n\n' );
            const judgePrompt = `${options.judge.instructions ?? 'Rank the candidates and return JSON: {"winnerId":"<id>","scores":{"<id>":0-1},"rationale":"..."}' }\n\n${rubricBlock}`;
            const judgeRes = await options.judge.agent.run( judgePrompt, { signal : options.signal } );

            totalSpendUSD += judgeRes.spendUSD;

            try
            {
                const parsed = JSON.parse( judgeRes.text ) as {
                    winnerId?  : string
                    scores?    : Record<string, number>
                    rationale? : string
                };

                if( parsed.scores )
                {
                    for( const item of succeeded )
                    {
                        if( typeof parsed.scores[ item.id ] === 'number' )
                        {
                            item.score = parsed.scores[ item.id ];
                        }
                    }
                }

                if( parsed.winnerId )
                {
                    const explicit = succeeded.find( ( c ) => {return c.id === parsed.winnerId;} );

                    if( explicit )
                    {
                        explicit.rationale = parsed.rationale;
                        winner = explicit;
                    }
                }
            }
            catch
            {
                // Leave default winner if judge returned non-JSON prose.
            }
        }

        const ranked = [ ...succeeded ].sort( ( a, b ) => {return ( b.score ?? -Infinity ) - ( a.score ?? -Infinity );} );

        if( ranked[ 0 ]?.score !== undefined )
        {
            winner = ranked[ 0 ];
        }
    }

    let synthesized: string | undefined;

    if( options.synthesizer && succeeded.length > 0 )
    {
        const prompt = succeeded
            .map( ( c ) => {return `Candidate '${c.id}' (score: ${c.score ?? 'n/a'}):\n${c.text}`;} )
            .join( '\n\n' );
        const synthInput = `Synthesize the strongest single answer from these candidates:\n\n${prompt}`;

        if( isAgent( options.synthesizer ) )
        {
            const synthRes = await options.synthesizer.run( synthInput, { signal : options.signal } );

            synthesized = synthRes.text;
            totalSpendUSD += synthRes.spendUSD;
        }
        else
        {
            const synthRes = await options.synthesizer.generate( {
                messages : [ { role : 'user', content : synthInput } ],
                signal   : options.signal
            } );

            synthesized = synthRes.content;
        }
    }

    return {
        winner,
        candidates : outcomes,
        ...( synthesized !== undefined ? { synthesized } : {} ),
        totalSpendUSD
    };
}
