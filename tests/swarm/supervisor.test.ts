import { describe, it, expect, afterEach } from 'vitest';
import { SwarmSupervisor } from '../../src/swarm/supervisor.js';
import { TaskBoard } from '../../src/swarm/task-board.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { SpendTracker } from '../../src/spend/tracker.js';
import { createMockModel } from '../../src/testing/index.js';
import { AIError } from '../../src/core/error.js';
import type { SwarmEvent } from '../../src/swarm/types.js';

describe( 'SwarmSupervisor', () =>
{
    const supervisors: SwarmSupervisor[] = [];

    afterEach( async () =>
    {
        for( const s of supervisors )
        {
            await s.killAll();
        }

        supervisors.length = 0;
    } );

    it( 'spawns single and sharded workers, rolls up spend, forks checkpoints, and hot-switches models', async () =>
    {
        const store = new MemoryDocStore();
        const taskBoard = new TaskBoard( { store } );
        const rootTracker = new SpendTracker();
        const events: SwarmEvent[] = [];
        const usage = { promptTokens : 1_000, completionTokens : 500, totalTokens : 1_500 };

        const primaryModel = createMockModel( {
            provider  : 'openai',
            model     : 'gpt-4o',
            responses : [
                { role : 'assistant', content : 'working on it', usage, finishReason : 'stop', raw : {} },
                { role : 'assistant', content : 'shard 1 done', usage, finishReason : 'stop', raw : {} },
                { role : 'assistant', content : 'shard 2 done', usage, finishReason : 'stop', raw : {} },
                { role : 'assistant', content : 'forked done', usage, finishReason : 'stop', raw : {} },
                { role : 'assistant', content : 'resumed on fallback', usage, finishReason : 'stop', raw : {} }
            ]
        } );
        const fallbackModel = createMockModel( {
            provider  : 'anthropic',
            model     : 'claude-sonnet-4-5',
            responses : [ { role : 'assistant', content : 'running on claude', usage, finishReason : 'stop', raw : {} } ]
        } );

        const supervisor = new SwarmSupervisor( {
            store,
            taskBoard,
            spendTracker : rootTracker,
            defaultModel : primaryModel,
            onEvent      : ( ev ) => {events.push( ev );}
        } );

        supervisors.push( supervisor );

        const [ lead ] = await supervisor.spawn( {
            name  : 'lead',
            role  : 'Coordinator',
            brief : 'Plan the refactor'
        } );

        expect( lead ).toBe( 'lead' );

        // Wait for lead to process its initial brief.
        await waitFor( () => {return ( supervisor.getWorker( 'lead' )?.turns ?? 0 ) >= 1;} );

        // Sharded fan-out.
        const shards = await supervisor.spawn( {
            name  : 'shard',
            brief : 'Analyze slice',
            tasks : [ 'slice-a', 'slice-b' ]
        } );

        expect( shards ).toEqual( [ 'shard-1', 'shard-2' ] );
        await waitFor( () =>
        {
            return ( supervisor.getWorker( 'shard-1' )?.turns ?? 0 ) >= 1
                && ( supervisor.getWorker( 'shard-2' )?.turns ?? 0 ) >= 1;
        } );

        // Fork from lead's checkpoint.
        const [ forked ] = await supervisor.spawn( {
            name  : 'forked',
            brief : 'Explore alt path',
            fork  : 'lead'
        } );

        expect( forked ).toBe( 'forked' );
        expect( supervisor.getWorker( 'forked' )?.forkedFrom ).toBe( 'lead' );
        await waitFor( () => {return ( supervisor.getWorker( 'forked' )?.turns ?? 0 ) >= 1;} );

        // Hierarchical spend rolled up to root tracker.
        expect( rootTracker.totalSpendUSD ).toBeGreaterThan( 0 );
        expect( rootTracker.records.length ).toBeGreaterThanOrEqual( 4 );

        // Stop and hot-switch model on a group.
        await supervisor.stop( 'lead' );
        expect( supervisor.getWorker( 'lead' )?.state ).toBe( 'stopped' );

        const switched = await supervisor.switchModel( 'lead', fallbackModel, { reason : 'quota exhausted' } );

        expect( switched ).toEqual( [ 'lead' ] );
        expect( supervisor.getWorker( 'lead' )?.model ).toBe( 'claude-sonnet-4-5' );
        await waitFor( () => {return ( supervisor.getWorker( 'lead' )?.turns ?? 0 ) >= 2;} );

        expect( await supervisor.waitForIdle( { timeoutMs : 1_000 } ) ).toBe( true );
        expect( events.some( ( e ) => {return e.type === 'worker:model_changed';} ) ).toBe( true );
        expect( supervisor.status().length ).toBe( 4 );

        // Duplicate name and invalid name errors.
        await expect( supervisor.spawn( { name : 'lead', brief : 'dup' } ) ).rejects.toThrow( AIError );
        await expect( supervisor.spawn( { name : 'all', brief : 'bad' } ) ).rejects.toThrow( AIError );
        await expect( supervisor.switchModel( 'missing', fallbackModel ) ).rejects.toThrow( AIError );

        await supervisor.kill( 'lead' );
        expect( supervisor.getWorker( 'lead' )?.state ).toBe( 'killed' );
        await expect( supervisor.wake( 'lead' ) ).rejects.toThrow( AIError );
    } );

    it( 'transitions worker to blocked when global swarm budget refuses model call', async () =>
    {
        const rootTracker = new SpendTracker( { categoryBudgets : { model : 0.0001 } } );

        // Exhaust the global budget upfront.
        rootTracker.record( 'gpt-4o', { promptTokens : 100_000, completionTokens : 10_000, totalTokens : 110_000 }, { provider : 'openai' } );

        const supervisor = new SwarmSupervisor( {
            spendTracker : rootTracker,
            defaultModel : createMockModel( { provider : 'openai', model : 'gpt-4o', responses : [ { role : 'assistant', content : 'never', finishReason : 'stop', raw : {} } ] } )
        } );

        supervisors.push( supervisor );

        await supervisor.spawn( { name : 'capped', brief : 'try running' } );
        await waitFor( () => {return supervisor.getWorker( 'capped' )?.state === 'blocked';} );

        expect( supervisor.getWorker( 'capped' )?.lastError ).toMatch( /budget/i );
    } );
} );

async function waitFor( predicate: () => boolean, timeoutMs: number = 2_000 ): Promise<void>
{
    const deadline = Date.now() + timeoutMs;

    while( Date.now() < deadline )
    {
        if( predicate() ){return;}

        await new Promise<void>( ( resolve ) => {setTimeout( resolve, 10 );} );
    }

    throw new Error( `Timed out waiting for condition after ${timeoutMs}ms` );
}
