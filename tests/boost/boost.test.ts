import { describe, it, expect } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { createTool } from '../../src/agent/tool.js';
import { createDecisionVerifier, runVerifyLoop } from '../../src/boost/verify-loop.js';
import { runBakeoff } from '../../src/boost/bakeoff.js';
import { createPlanExecuteRunner } from '../../src/boost/plan-execute.js';
import { createMockModel } from '../../src/testing/index.js';
import { SpendTracker } from '../../src/spend/tracker.js';
import { AIError, InvalidInputError } from '../../src/core/error.js';
import type { DecisionModel } from '../../src/core/decision.js';

function fakeDecisionModel( probability: number, scoreNormalized: number ): DecisionModel
{
    return {
        provider : 'mock',
        model    : 'judge-1',
        async decide( req )
        {
            const answers: Record<string, unknown> = {};

            for( const [ k, q ] of Object.entries( req.questions ) )
            {
                if( q.type === 'score' )
                {
                    const levelVal = scoreNormalized * ( q.levels.length - 1 );

                    answers[ k ] = { type : 'score', value : levelVal, probabilities : [], confidence : 0.9 };
                }
                else
                {
                    answers[ k ] = { type : 'yesNo', value : probability, probability };
                }
            }

            return { calibrated : true, model : 'judge-1', answers : answers as any, raw : {} };
        }
    };
}

describe( '@webergency-utils/ai/boost', () =>
{
    it( 'runs verify-and-repair loop until deterministic and decision verifiers pass', async () =>
    {
        const tracker = new SpendTracker();
        let attemptSeen = 0;

        const agent = new Agent( {
            model : createMockModel( {
                provider  : 'openai',
                model     : 'gpt-4o',
                responses : [
                    { role : 'assistant', content : 'draft without marker', finishReason : 'stop', raw : {} },
                    { role : 'assistant', content : 'fixed READY', finishReason : 'stop', raw : {} }
                ]
            } )
        } );

        const result = await runVerifyLoop( {
            agent,
            input        : 'produce output',
            maxAttempts  : 3,
            spendTracker : tracker,
            verifiers    : [
                {
                    name  : 'has-ready',
                    check : ( res ) =>
                    {
                        attemptSeen += 1;

                        return res.text.includes( 'READY' )
                            ? { pass : true }
                            : { pass : false, summary : 'missing READY token', issues : [ 'Include READY' ] };
                    }
                },
                createDecisionVerifier( {
                    name   : 'rubric',
                    model  : fakeDecisionModel( 0.95, 0.9 ),
                    rubric : 'Is the answer complete?'
                } )
            ]
        } );

        expect( result.passed ).toBe( true );
        expect( result.attempts ).toBe( 2 );
        expect( attemptSeen ).toBe( 2 );
        expect( result.history ).toHaveLength( 2 );

        // Score-mode verifier failure path.
        const failed = await runVerifyLoop( {
            agent : new Agent( {
                model : createMockModel( {
                    provider  : 'openai',
                    model     : 'gpt-4o',
                    responses : [ { role : 'assistant', content : 'weak', finishReason : 'stop', raw : {} } ]
                } )
            } ),
            input       : 'try',
            maxAttempts : 1,
            verifiers   : [
                createDecisionVerifier( {
                    name          : 'score-check',
                    model         : fakeDecisionModel( 0.1, 0.3 ),
                    rubric        : 'Quality',
                    mode          : 'score',
                    passThreshold : 0.7
                } )
            ]
        } );

        expect( failed.passed ).toBe( false );
        expect( failed.attempts ).toBe( 1 );
    } );

    it( 'runs parallel bakeoff with scorer, decisionModel, judge agent, and synthesizer', async () =>
    {
        await expect( runBakeoff( { input : 'x', candidates : [] } ) ).rejects.toThrow( InvalidInputError );

        const res1 = await runBakeoff( {
            input      : 'Explain caches',
            candidates : [
                { id : 'a', model : createMockModel( { provider : 'openai', model : 'm1', responses : [ { role : 'assistant', content : 'short', finishReason : 'stop', raw : {} } ] } ) },
                { id : 'b', model : createMockModel( { provider : 'anthropic', model : 'm2', responses : [ { role : 'assistant', content : 'much better detailed answer', finishReason : 'stop', raw : {} } ] } ) },
                { id : 'bad', model : createMockModel( { provider : 'openai', model : 'm3', responses : [ new Error( 'down' ) ] } ) }
            ],
            judge       : { scorer : ( c ) => ( { score : c.text.length, rationale : 'length' } ) },
            synthesizer : createMockModel( { provider : 'openai', model : 'synth', responses : [ { role : 'assistant', content : 'combined answer', finishReason : 'stop', raw : {} } ] } )
        } );

        expect( res1.winner?.id ).toBe( 'b' );
        expect( res1.synthesized ).toBe( 'combined answer' );
        expect( res1.candidates.find( ( c ) => {return c.id === 'bad';} )?.ok ).toBe( false );

        const res2 = await runBakeoff( {
            input      : 'test',
            candidates : [
                { id : 'c1', model : createMockModel( { provider : 'openai', model : 'm1', responses : [ { role : 'assistant', content : 'one', finishReason : 'stop', raw : {} } ] } ) }
            ],
            judge : { decisionModel : fakeDecisionModel( 0.95, 0.88 ), rubric : 'good?' }
        } );

        expect( res2.winner?.score ).toBe( 0.88 );

        const judgeAgent = new Agent( {
            model : createMockModel( {
                provider  : 'openai',
                model     : 'judge',
                responses : [ { role : 'assistant', content : JSON.stringify( { winnerId : 'c2', scores : { c1 : 0.4, c2 : 0.9 }, rationale : 'cleaner' } ), finishReason : 'stop', raw : {} } ]
            } )
        } );
        const res3 = await runBakeoff( {
            input      : 'test',
            candidates : [
                { id : 'c1', model : createMockModel( { provider : 'openai', model : 'm1', responses : [ { role : 'assistant', content : 'v1', finishReason : 'stop', raw : {} } ] } ) },
                { id : 'c2', model : createMockModel( { provider : 'openai', model : 'm2', responses : [ { role : 'assistant', content : 'v2', finishReason : 'stop', raw : {} } ] } ) }
            ],
            judge : { agent : judgeAgent }
        } );

        expect( res3.winner?.id ).toBe( 'c2' );
    } );

    it( 'runs PlanExecuteRunner with read-only planning, approval gate, execution, and verification', async () =>
    {
        const readTool = createTool( { name : 'read', description : 'read', parameters : {}, execute : async () => 'data' } );
        const writeTool = createTool( { name : 'write', description : 'write', parameters : {}, execute : async () => 'saved' } );
        const seenPlannerTools: string[][] = [];

        const runner = createPlanExecuteRunner( {
            plannerModel : createMockModel( {
                provider : 'anthropic',
                model    : 'opus',
                handler  : ( req ) =>
                {
                    seenPlannerTools.push( ( req.tools ?? [] ).map( ( t ) => {return t.name;} ) );

                    return { role : 'assistant', content : '1. Edit file\n2. Test', finishReason : 'stop', raw : {} };
                }
            } ),
            executorModel : createMockModel( {
                provider  : 'openai',
                model     : 'mini',
                responses : [ { role : 'assistant', content : 'DONE', finishReason : 'stop', raw : {} } ]
            } ),
            tools               : [ readTool, writeTool ],
            writeToolNames      : [ 'write' ],
            requirePlanApproval : true,
            verifiers           : [ { name : 'done-check', check : ( r ) => ( { pass : r.text.includes( 'DONE' ) } ) } ]
        } );

        const paused = await runner.run( 'implement feature', { threadId : 'pe-1' } );

        expect( seenPlannerTools[ 0 ] ).toEqual( [ 'read' ] );
        expect( paused.status ).toBe( 'awaiting_approval' );

        const finished = await runner.approve( 'pe-1', 'go ahead' );

        expect( finished.status ).toBe( 'completed' );
        await expect( runner.approve( 'missing' ) ).rejects.toThrow( AIError );

        // Non-approval, no-verifier flow with separate plan/execute budgets.
        const tracker = new SpendTracker();
        const directRunner = createPlanExecuteRunner( {
            plannerModel     : createMockModel( { provider : 'openai', model : 'gpt-4o', responses : [ { role : 'assistant', content : 'plan', finishReason : 'stop', raw : {} } ] } ),
            executorModel    : createMockModel( { provider : 'openai', model : 'gpt-4o', responses : [ { role : 'assistant', content : 'executed', finishReason : 'stop', raw : {} } ] } ),
            spendTracker     : tracker,
            planBudgetUSD    : 1.0,
            executeBudgetUSD : 1.0
        } );
        const directRes = await directRunner.run( 'do it' );

        expect( directRes.status ).toBe( 'completed' );
    } );

    it( 'handles agent candidates, agent synthesizer, numeric scorer, non-JSON judge, and verify abort/budget', async () =>
    {
        const agentCandidate = new Agent( {
            model : createMockModel( { provider : 'openai', model : 'm1', responses : [ { role : 'assistant', content : 'from agent', finishReason : 'stop', raw : {} } ] } )
        } );
        const synthAgent = new Agent( {
            model : createMockModel( { provider : 'openai', model : 'm2', responses : [ { role : 'assistant', content : 'synth agent out', finishReason : 'stop', raw : {} } ] } )
        } );
        const badJudge = new Agent( {
            model : createMockModel( { provider : 'openai', model : 'judge', responses : [ { role : 'assistant', content : 'not json', finishReason : 'stop', raw : {} } ] } )
        } );

        const res = await runBakeoff( {
            input      : 'q',
            candidates : [
                { id : 'ag', agent : agentCandidate },
                { id : 'missing' }
            ],
            judge       : { agent : badJudge },
            synthesizer : synthAgent
        } );

        expect( res.winner?.id ).toBe( 'ag' );
        expect( res.synthesized ).toBe( 'synth agent out' );

        const numeric = await runBakeoff( {
            input      : 'q',
            candidates : [ { id : 'n1', model : createMockModel( { provider : 'openai', model : 'm1', responses : [ { role : 'assistant', content : 'ok', finishReason : 'stop', raw : {} } ] } ) } ],
            judge      : { scorer : () => 0.75 }
        } );

        expect( numeric.winner?.score ).toBe( 0.75 );

        const controller = new AbortController();

        controller.abort();
        await expect( runVerifyLoop( {
            agent        : agentCandidate,
            input        : 'x',
            verifiers    : [ { name : 'ok', check : () => ( { pass : true } ) } ],
            maxBudgetUSD : 1.0,
            signal       : controller.signal
        } ) ).rejects.toThrow();
    } );
} );
