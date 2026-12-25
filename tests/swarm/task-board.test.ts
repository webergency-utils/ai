import { describe, it, expect } from 'vitest';
import { TaskBoard, TaskLeaseError } from '../../src/swarm/task-board.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { AIError } from '../../src/core/error.js';

describe( 'TaskBoard', () =>
{
    it( 'creates tasks, enforces dependencies, priority ordering, and atomic single-winner claiming', async () =>
    {
        let clock = 1_000;
        const board = new TaskBoard( { store : new MemoryDocStore(), now : () => clock } );

        await board.create( { id : 't-low', title : 'low', priority : 1 } );
        await board.create( { id : 't-high', title : 'high', priority : 10 } );
        await board.create( { id : 't-dep', title : 'depends on high', priority : 100, dependsOn : [ 't-high' ] } );

        await expect( board.create( { id : 't-low', title : 'dup' } ) ).rejects.toThrow( AIError );

        // Dependent task is blocked until t-high finishes, so claimNext returns t-high first.
        const [ c1, c2 ] = await Promise.all( [
            board.claim( 't-high', 'w1', { ttlMs : 500 } ),
            board.claim( 't-high', 'w2', { ttlMs : 500 } )
        ] );

        const winners = [ c1, c2 ].filter( Boolean );

        expect( winners ).toHaveLength( 1 );
        const won = winners[ 0 ]!;

        expect( won.leaseToken ).toBeDefined();

        // Wrong owner / token cannot complete or heartbeat.
        await expect( board.complete( 't-high', 'other', won.leaseToken! ) ).rejects.toThrow( TaskLeaseError );
        await expect( board.heartbeat( 't-high', won.owner!, 'bad-token' ) ).rejects.toThrow( TaskLeaseError );

        // Heartbeat extends lease.
        clock += 400;
        const extended = await board.heartbeat( 't-high', won.owner!, won.leaseToken!, 500 );

        expect( extended.leaseExpiresAt ).toBe( clock + 500 );

        // Complete unblocks t-dep.
        await board.complete( 't-high', won.owner!, won.leaseToken!, { ok : true } );
        const next = await board.claimNext( 'w3', { ttlMs : 500 } );

        expect( next?.id ).toBe( 't-dep' );
    } );

    it( 'reclaims expired leases, handles release/fail/requeue/cancel, and enforces maxAttempts', async () =>
    {
        let clock = 10_000;
        const board = new TaskBoard( { now : () => clock } );

        await board.create( { id : 'job', title : 'flaky job', maxAttempts : 2, metadata : { team : 'core' } } );

        const first = await board.claimNext( 'w1', { ttlMs : 100, filter : { metadata : { team : 'core' } } } );

        expect( first?.attempts ).toBe( 1 );

        // Lease expires -> w1 can no longer complete, w2 can reclaim.
        clock += 200;
        await expect( board.complete( 'job', 'w1', first!.leaseToken! ) ).rejects.toThrow( TaskLeaseError );

        const second = await board.claim( 'job', 'w2', { ttlMs : 100 } );

        expect( second?.owner ).toBe( 'w2' );
        expect( second?.attempts ).toBe( 2 );

        // Requeue at maxAttempts transitions to failed instead of pending.
        const failed = await board.fail( 'job', 'w2', second!.leaseToken!, 'boom', { requeue : true } );

        expect( failed.status ).toBe( 'failed' );
        await expect( board.cancel( 'job' ) ).rejects.toThrow( TaskLeaseError );

        // Release and cancel flow on a fresh task.
        await board.create( { id : 'job2', title : 'release me' } );
        const claimed = await board.claim( 'job2', 'w1' );
        const released = await board.release( 'job2', 'w1', claimed!.leaseToken!, 'busy' );

        expect( released.status ).toBe( 'pending' );
        const cancelled = await board.cancel( 'job2', 'no longer needed' );

        expect( cancelled.status ).toBe( 'cancelled' );
        expect( await board.get( 'nonexistent' ) ).toBeNull();
    } );
} );
