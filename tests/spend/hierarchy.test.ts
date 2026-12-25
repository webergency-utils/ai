import { describe, it, expect } from 'vitest';
import { SpendTracker, type SpendWarningEvent } from '../../src/spend/tracker.js';
import { Agent } from '../../src/agent/agent.js';
import { SimpleExecutionContext } from '../../src/agent/context.js';
import { createTool } from '../../src/agent/tool.js';
import { createMockModel } from '../../src/testing/index.js';
import { BudgetRefusedError } from '../../src/core/error.js';
import type { ModelResponse } from '../../src/core/types.js';

function resp( content: string, extra: Partial<ModelResponse> = {} ): ModelResponse
{
    return {
        role         : 'assistant',
        content,
        finishReason : extra.toolCalls?.length ? 'tool_calls' : 'stop',
        raw          : {},
        ...extra
    };
}

describe( 'SpendTracker hierarchical rollup', () =>
{
    it( 'rolls up spend across 3 levels (org -> swarm -> worker) and enforces parent budget pre-flight', () =>
    {
        const org = new SpendTracker( {
            categoryBudgets  : { model : 0.05 },
            warningThreshold : 0.5
        } );
        const swarm = org.createChildTracker( {
            categoryBudgets : { model : 0.10 }
        } );
        const worker = swarm.getThreadTracker( 'worker-1', {
            categoryBudgets : { model : 0.10 }
        } );

        expect( worker.parent ).toBe( swarm );
        expect( swarm.parent ).toBe( org );
        expect( worker.isDescendantOf( org ) ).toBe( true );
        expect( worker.isDescendantOf( swarm ) ).toBe( true );
        expect( org.isDescendantOf( worker ) ).toBe( false );

        const orgWarnings: SpendWarningEvent[] = [];

        org.on( 'warning', ( e ) => {orgWarnings.push( e );} );

        worker.record( 'gpt-4o', {
            promptTokens           : 10_000,
            completionTokens       : 5_000,
            totalTokens            : 15_000,
            cachedPromptReadTokens : 6_000
        }, { provider : 'openai', threadId : 'worker-1', agentId : 'w1' } );

        expect( worker.totalSpendUSD ).toBeGreaterThan( 0 );
        expect( swarm.totalSpendUSD ).toBeCloseTo( worker.totalSpendUSD, 10 );
        expect( org.totalSpendUSD ).toBeCloseTo( worker.totalSpendUSD, 10 );
        expect( org.getCategorySpend( 'model' ) ).toBeCloseTo( worker.getCategorySpend( 'model' ), 10 );
        expect( orgWarnings.length ).toBeGreaterThan( 0 );

        // analyzeCacheEfficiency on parent reflects child model calls.
        const report = org.analyzeCacheEfficiency();

        expect( report.totalCalls ).toBe( 1 );

        // Parent budget is exhausted -> child pre-flight refuses even though child's own limit is higher.
        expect( () => worker.assertModelCallAllowed( { provider : 'openai', model : 'gpt-4o' } ) )
            .toThrow( BudgetRefusedError );
    } );

    it( 'propagates category spend and spend gaps upward when rollup is enabled', () =>
    {
        const parent = new SpendTracker();
        const child = parent.createChildTracker();
        const isolated = parent.createChildTracker( { rollup : false } );
        const parentGaps: SpendWarningEvent[] = [];

        parent.on( 'warning', ( e ) => {parentGaps.push( e );} );

        child.recordCategorySpend( { category : 'tools', costUSD : 0.12 } );
        isolated.recordCategorySpend( { category : 'tools', costUSD : 0.99 } );
        child.recordSpendGap( 'missing usage', { step : 1 }, { threadId : 't1', agentId : 'a1' } );
        isolated.recordSpendGap( 'isolated gap' );

        expect( parent.getCategorySpend( 'tools' ) ).toBeCloseTo( 0.12, 10 );
        expect( isolated.getCategorySpend( 'tools' ) ).toBeCloseTo( 0.99, 10 );
        expect( parentGaps ).toHaveLength( 1 );
        expect( parentGaps[ 0 ]?.message ).toBe( 'missing usage' );
    } );

    it( 'walks parent chain without throwing on valid acyclic trees', () =>
    {
        const a = new SpendTracker();
        const b = a.createChildTracker();
        const c = new SpendTracker( { parent : b } );

        expect( c.parent ).toBe( b );
        expect( c.isDescendantOf( a ) ).toBe( true );
    } );

    it( 'does not double-count spend when Agent and subagent share a parent/child tracker hierarchy', async () =>
    {
        const rootTracker = new SpendTracker();
        const usage = { promptTokens : 1_000, completionTokens : 500, totalTokens : 1_500 };

        const childModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [ resp( 'child done', { usage } ) ]
        } );
        const childAgent = new Agent( {
            model        : childModel,
            spendTracker : rootTracker
        } );
        const childTool = childAgent.asTool( {
            name         : 'helper',
            description  : 'delegate task',
            maxBudgetUSD : 1.0
        } );

        const parentModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                resp( '', {
                    toolCalls : [ { id : 'tc_1', name : 'helper', arguments : { task : 'do work' } } ],
                    usage
                } ),
                resp( 'all done', { usage } )
            ]
        } );
        const parentAgent = new Agent( {
            model        : parentModel,
            tools        : [ childTool ],
            spendTracker : rootTracker
        } );

        const result = await parentAgent.run( 'start' );

        expect( result.text ).toBe( 'all done' );
        // Exactly 3 model calls (parent step 0, child step 0, parent step 1) — no double-counting.
        expect( rootTracker.records ).toHaveLength( 3 );
    } );

    it( 'does not double-count when child agent has a child tracker and runs under parent context', async () =>
    {
        const rootTracker = new SpendTracker();
        const childTracker = rootTracker.createChildTracker();
        const usage = { promptTokens : 1_000, completionTokens : 500, totalTokens : 1_500 };

        const childModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [ resp( 'child done', { usage } ) ]
        } );
        const childAgent = new Agent( {
            model        : childModel,
            spendTracker : childTracker
        } );
        const childTool = childAgent.asTool( {
            name        : 'worker',
            description : 'run worker'
        } );

        const parentModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                resp( '', {
                    toolCalls : [ { id : 'tc_1', name : 'worker', arguments : { task : 'hi' } } ],
                    usage
                } ),
                resp( 'done', { usage } )
            ]
        } );
        const parentAgent = new Agent( {
            model        : parentModel,
            tools        : [ childTool ],
            spendTracker : rootTracker
        } );

        await parentAgent.run( 'go' );

        expect( childTracker.records ).toHaveLength( 1 );
        expect( rootTracker.records ).toHaveLength( 3 );
    } );

    it( 'keeps unrelated trackers isolated when both are present', async () =>
    {
        const agentTracker = new SpendTracker();
        const ctxTracker = new SpendTracker();
        const usage = { promptTokens : 1_000, completionTokens : 500, totalTokens : 1_500 };

        const agent = new Agent( {
            model        : createMockModel( { provider : 'openai', model : 'gpt-4o', responses : [ resp( 'ok', { usage } ) ] } ),
            tools        : [ createTool( { name : 'noop', description : 'noop', parameters : {}, execute : async () => 'ok' } ) ],
            spendTracker : agentTracker
        } );

        await agent.run( 'hello', {
            context : new SimpleExecutionContext( {
                threadId : 't',
                agentId  : 'a',
                tracker  : ctxTracker
            } )
        } );

        expect( agentTracker.records ).toHaveLength( 1 );
        expect( ctxTracker.records ).toHaveLength( 1 );
    } );
} );
