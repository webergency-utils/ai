import { question, type DecisionModel } from '../core/decision.js';
import { CancelledError } from '../core/error.js';
import { SimpleExecutionContext } from '../agent/context.js';
import { SpendTracker } from '../spend/tracker.js';
import type { AgentResult } from '../agent/agent.js';
import type { Verifier, VerifierCheckResult, VerifyAttemptRecord, VerifyLoopOptions, VerifyLoopResult } from './types.js';

function defaultFormatFeedback( failed: VerifierCheckResult[], attempt: number ): string
{
    const sections = failed.map( ( check ) =>
    {
        const header = `- Verifier '${check.name}' failed${check.summary ? `: ${check.summary}` : ''}`;
        const issues = ( check.issues ?? [] ).map( ( issue ) => {return `  * ${issue}`;} );

        return [ header, ...issues ].join( '\n' );
    } );

    return `Attempt ${attempt} failed verification. Fix every issue below and try again:\n${sections.join( '\n' )}`;
}

export function createDecisionVerifier( options: {
    name           : string
    model          : DecisionModel
    rubric         : string
    mode?          : 'yes_no' | 'score'
    passThreshold? : number
} ): Verifier
{
    const mode = options.mode ?? 'yes_no';
    const passThreshold = options.passThreshold ?? 0.7;

    return {
        name  : options.name,
        check : async ( result: AgentResult ) =>
        {
            if( mode === 'score' )
            {
                const res = await options.model.decide( {
                    input     : result.text,
                    questions : {
                        check : question.score( [ '0', '1', '2', '3', '4' ], { instructions : options.rubric } )
                    }
                } );
                const rawScore = res.answers.check.value;
                const normalized = rawScore / 4;
                const pass = normalized >= passThreshold;

                return {
                    pass,
                    score   : normalized,
                    summary : `Score ${normalized.toFixed( 2 )} (${pass ? '>=' : '<'} ${passThreshold.toFixed( 2 )})`
                };
            }

            const res = await options.model.decide( {
                input     : result.text,
                questions : {
                    check : question.yesNo( { instructions : options.rubric } )
                }
            } );
            const prob = res.answers.check.probability;
            const pass = prob >= passThreshold;

            return {
                pass,
                score   : prob,
                summary : pass ? `Approved (${prob.toFixed( 2 )})` : `Rejected (${prob.toFixed( 2 )})`
            };
        }
    };
}

export async function runVerifyLoop( options: VerifyLoopOptions ): Promise<VerifyLoopResult>
{
    const maxAttempts = Math.max( 1, options.maxAttempts ?? 3 );
    const threadId = options.threadId ?? `verify_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 8 )}`;
    const agentId = options.agentId ?? 'verify_agent';
    const formatFeedback = options.formatFeedback ?? defaultFormatFeedback;
    const tracker = options.maxBudgetUSD !== undefined
        ? ( options.spendTracker
            ? options.spendTracker.createChildTracker( {
                maxBudgetUSD    : options.maxBudgetUSD,
                categoryBudgets : { model : options.maxBudgetUSD }
            } )
            : new SpendTracker( {
                maxBudgetUSD    : options.maxBudgetUSD,
                categoryBudgets : { model : options.maxBudgetUSD }
            } ) )
        : options.spendTracker;

    const history: VerifyAttemptRecord[] = [];
    let currentInput = options.input;
    let lastResult!: AgentResult;

    for( let attempt = 1; attempt <= maxAttempts; attempt++ )
    {
        if( options.signal?.aborted )
        {
            throw new CancelledError( 'Verify loop aborted', options.signal.reason );
        }

        const context = tracker
            ? new SimpleExecutionContext( { threadId, agentId, tracker } )
            : undefined;

        const result = await options.agent.run( currentInput, {
            threadId,
            agentId,
            ...( context ? { context } : {} ),
            ...( options.signal ? { signal : options.signal } : {} )
        } );

        lastResult = result;

        const checks: VerifierCheckResult[] = [];

        for( const verifier of options.verifiers )
        {
            const outcome = await verifier.check( result, attempt );

            checks.push( { name : verifier.name, ...outcome } );
        }

        const passed = checks.every( ( c ) => {return c.pass;} );
        const record: VerifyAttemptRecord = { attempt, result, checks, passed };

        history.push( record );
        options.onAttempt?.( record );

        if( passed )
        {
            return {
                passed        : true,
                attempts      : attempt,
                result,
                history,
                totalSpendUSD : tracker ? tracker.totalSpendUSD : result.spendUSD
            };
        }

        if( attempt < maxAttempts )
        {
            const failed = checks.filter( ( c ) => {return !c.pass;} );

            currentInput = formatFeedback( failed, attempt );
        }
    }

    return {
        passed        : false,
        attempts      : maxAttempts,
        result        : lastResult,
        history,
        totalSpendUSD : tracker ? tracker.totalSpendUSD : lastResult.spendUSD
    };
}
