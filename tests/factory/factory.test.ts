import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { WorktreeManager } from '../../src/factory/worktree.js';
import { ProcessManager } from '../../src/factory/process-manager.js';
import { createWorkspaceTools } from '../../src/factory/workspace-tools.js';
import { FactoryScheduler, matchesCron } from '../../src/factory/scheduler.js';
import { MemoryDocStore } from '../../src/storage/document.js';
import { InvalidInputError, PathEscapeError } from '../../src/core/error.js';

describe( '@webergency-utils/ai/factory', () =>
{
    const tempDirs: string[] = [];

    const makeTempDir = async (): Promise<string> =>
    {
        const dir = await fs.mkdtemp( path.join( os.tmpdir(), 'ai-factory-test-' ) );

        tempDirs.push( dir );

        return dir;
    };

    afterEach( async () =>
    {
        for( const dir of tempDirs )
        {
            await fs.rm( dir, { recursive : true, force : true } );
        }

        tempDirs.length = 0;
    } );

    it( 'creates, lists, diffs, and removes isolated git worktrees', async () =>
    {
        const repo = await makeTempDir();

        execFileSync( 'git', [ 'init' ], { cwd : repo } );
        execFileSync( 'git', [ 'config', 'user.email', 'test@example.com' ], { cwd : repo } );
        execFileSync( 'git', [ 'config', 'user.name', 'Test' ], { cwd : repo } );
        await fs.writeFile( path.join( repo, 'README.md' ), 'hello\n', 'utf8' );
        execFileSync( 'git', [ 'add', '.' ], { cwd : repo } );
        execFileSync( 'git', [ 'commit', '-m', 'init' ], { cwd : repo } );

        const wt = new WorktreeManager( repo );
        const created = await wt.create( 'task-1' );

        expect( created.branch ).toBe( 'wt/task-1' );
        expect( ( await wt.list() ).length ).toBeGreaterThanOrEqual( 2 );

        await fs.writeFile( path.join( created.path, 'README.md' ), 'hello world\n', 'utf8' );
        expect( await wt.diff( 'task-1' ) ).toContain( '+hello world' );

        await wt.remove( 'task-1', { force : true, deleteBranch : true } );
        expect( ( await wt.list() ).length ).toBe( 1 );
        expect( wt.baseDir ).toContain( '.worktrees' );
        expect( () => wt.pathFor( '../escape' ) ).toThrow( InvalidInputError );
        await expect( wt.create( 'badref', { branch : '../bad' } ) ).rejects.toThrow( InvalidInputError );
    } );

    it( 'executes bounded commands and manages background daemons with reactive exit', async () =>
    {
        const pm = new ProcessManager();
        const res = await pm.exec( 'node -e "console.log(\'hi\')"' );

        expect( res.exitCode ).toBe( 0 );
        expect( res.stdout.trim() ).toBe( 'hi' );

        const trunc = await pm.exec( 'node -e "console.log(\'x\'.repeat(100))"', { maxOutputBytes : 20 } );

        expect( trunc.truncated ).toBe( true );

        const timed = await pm.exec( 'node -e "setTimeout(() => {}, 5000)"', { timeoutMs : 30 } );

        expect( timed.timedOut ).toBe( true );

        const daemon = pm.spawnDaemon( 'd1', 'node -e "setTimeout(() => console.log(\'done\'), 30)"' );

        expect( () => pm.spawnDaemon( 'd1', 'node -e "1"' ) ).toThrow();
        expect( pm.listDaemons() ).toHaveLength( 1 );
        const exit = await daemon.waitForExit();

        expect( exit.exitCode ).toBe( 0 );
        expect( daemon.status() ).toBe( 'exited' );
        expect( daemon.readOutput().stdout.trim() ).toBe( 'done' );
        await pm.killAll();
    } );

    it( 'provides root-jailed workspace file, search, and opt-in shell tools', async () =>
    {
        const dir = await makeTempDir();
        const tools = createWorkspaceTools( dir, { allowShell : true } );
        const byName = new Map( tools.map( ( t ) => [ t.name, t ] ) );

        await byName.get( 'write_file' )!.run( { path : 'src/app.ts', content : 'export const answer = 42;\n' } );
        await expect( byName.get( 'write_file' )!.run( { path : 'src/app.ts', content : 'x', overwrite : false } ) ).rejects.toThrow( InvalidInputError );
        expect( await byName.get( 'read_file' )!.run( { path : 'src/app.ts' } ) ).toContain( '42' );
        await byName.get( 'edit_file' )!.run( { path : 'src/app.ts', target : '42', replacement : '43' } );
        await expect( byName.get( 'edit_file' )!.run( { path : 'src/app.ts', target : 'MISSING', replacement : 'x' } ) ).rejects.toThrow( InvalidInputError );
        expect( await byName.get( 'read_file' )!.run( { path : 'src/app.ts', startLine : 1, endLine : 1 } ) ).toContain( '43' );
        expect( await byName.get( 'list_files' )!.run( { dir : '.' } ) ).toContain( 'src/' );
        const hits = await byName.get( 'search_files' )!.run( { query : '43' } ) as Array<{ file : string }>;

        expect( hits[ 0 ]?.file ).toContain( 'app.ts' );
        await expect( byName.get( 'read_file' )!.run( { path : '../secret.txt' } ) ).rejects.toThrow( PathEscapeError );
        expect( byName.get( 'run_command' )?.requireApproval ).toBe( true );
        const cmdRes = await byName.get( 'run_command' )!.run( { command : 'node -e "console.log(123)"' } ) as { stdout : string };

        expect( cmdRes.stdout.trim() ).toBe( '123' );
    } );

    it( 'matches 5-field cron expressions and runs FactoryScheduler deterministically', async () =>
    {
        const d = new Date( 2026, 0, 5, 9, 30, 0 ); // Monday 09:30

        expect( matchesCron( '30 9 * * 1', d ) ).toBe( true );
        expect( matchesCron( '*/15 8-10 * * *', d ) ).toBe( true );
        expect( matchesCron( '0,15 9 * * *', d ) ).toBe( false );
        expect( () => matchesCron( '* * *', d ) ).toThrow( InvalidInputError );
        expect( () => matchesCron( '*/0 * * * *', d ) ).toThrow( InvalidInputError );
        expect( () => matchesCron( '99 * * * *', d ) ).toThrow( InvalidInputError );

        const store = new MemoryDocStore();
        const scheduler = new FactoryScheduler( { store } );
        let runs = 0;

        scheduler.scheduleCron( {
            id      : 'morning',
            cron    : '30 9 * * 1',
            handler : async () => {runs += 1;}
        } );
        scheduler.scheduleCron( {
            id      : 'failing',
            cron    : '30 9 * * 1',
            handler : async () => {throw new Error( 'job boom' );}
        } );

        expect( await scheduler.tick( d ) ).toEqual( [ 'morning', 'failing' ] );
        // Same minute does not double-fire.
        expect( await scheduler.tick( d ) ).toEqual( [] );
        expect( runs ).toBe( 1 );
        expect( scheduler.list()[ 0 ]?.runCount ).toBe( 1 );
        expect( scheduler.list()[ 1 ]?.lastError ).toBe( 'job boom' );
        expect( await store.get( 'factory_jobs', 'morning' ) ).not.toBeNull();

        let onceFired = false;

        scheduler.scheduleOnce( { id : 'once', delayMs : 5, handler : () => {onceFired = true;} } );
        scheduler.scheduleInterval( { id : 'int', intervalMs : 10_000, autoStart : false, handler : () => {} } );
        await new Promise<void>( ( resolve ) => {setTimeout( resolve, 25 );} );
        expect( onceFired ).toBe( true );
        expect( scheduler.cancel( 'missing' ) ).toBe( false );

        scheduler.stopAll();
        expect( scheduler.list().every( ( j ) => {return j.status === 'cancelled';} ) ).toBe( true );
    } );
} );
