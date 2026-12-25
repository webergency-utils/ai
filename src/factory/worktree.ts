import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AIError, InvalidInputError } from '../core/error.js';
import type { CreateWorktreeOptions, RemoveWorktreeOptions, WorktreeInfo } from './types.js';

const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_REF_RE = /^[a-zA-Z0-9._/-]{1,128}$/;

function runGit( args: string[], cwd: string ): Promise<{ stdout : string, stderr : string }>
{
    return new Promise( ( resolve, reject ) =>
    {
        execFile( 'git', args, { cwd, maxBuffer : 10 * 1024 * 1024 }, ( err, stdout, stderr ) =>
        {
            if( err )
            {
                reject( new AIError( `git ${args[ 0 ]} failed: ${( stderr || err.message ).trim()}`, 'FACTORY_GIT_ERROR', { args, stderr } ) );

                return;
            }

            resolve( { stdout, stderr } );
        } );
    } );
}

function assertSafeName( name: string ): void
{
    if( !SAFE_NAME_RE.test( name ) || name.includes( '..' ) )
    {
        throw new InvalidInputError( `Invalid worktree name '${name}'` );
    }
}

function assertSafeRef( ref: string ): void
{
    if( !SAFE_REF_RE.test( ref ) || ref.includes( '..' ) || ref.startsWith( '-' ) )
    {
        throw new InvalidInputError( `Invalid git ref '${ref}'` );
    }
}

function parseWorktreeList( stdout: string ): WorktreeInfo[]
{
    const blocks = stdout.trim().split( /\n\n+/ ).filter( Boolean );
    const results: WorktreeInfo[] = [];

    for( const block of blocks )
    {
        const entry: WorktreeInfo = { path : '' };

        for( const line of block.split( '\n' ) )
        {
            if( line.startsWith( 'worktree ' ) )
            {
                entry.path = line.slice( 9 ).trim();
                entry.name = path.basename( entry.path );
            }
            else if( line.startsWith( 'HEAD ' ) )
            {
                entry.head = line.slice( 5 ).trim();
            }
            else if( line.startsWith( 'branch ' ) )
            {
                entry.branch = line.slice( 7 ).trim().replace( /^refs\/heads\//, '' );
            }
            else if( line === 'bare' )
            {
                entry.bare = true;
            }
        }

        if( entry.path ){results.push( entry );}
    }

    return results;
}

export class WorktreeManager
{
    readonly #repoDir : string;
    readonly #baseDir : string;

    constructor( repoDir: string, baseDir?: string )
    {
        this.#repoDir = path.resolve( repoDir );
        this.#baseDir = path.resolve( baseDir ?? path.join( this.#repoDir, '.worktrees' ) );
    }

    public get baseDir(): string
    {
        return this.#baseDir;
    }

    public pathFor( name: string ): string
    {
        assertSafeName( name );

        return path.join( this.#baseDir, name );
    }

    public async create( name: string, options: CreateWorktreeOptions = {} ): Promise<WorktreeInfo>
    {
        assertSafeName( name );

        const targetPath = path.join( this.#baseDir, name );
        const branch = options.branch ?? `wt/${name}`;
        const baseRef = options.baseRef ?? 'HEAD';

        assertSafeRef( branch );
        assertSafeRef( baseRef );

        await fs.mkdir( this.#baseDir, { recursive : true } );
        await runGit( [ 'worktree', 'add', '-b', branch, targetPath, baseRef ], this.#repoDir );

        return {
            name,
            path : targetPath,
            branch
        };
    }

    public async list(): Promise<WorktreeInfo[]>
    {
        const { stdout } = await runGit( [ 'worktree', 'list', '--porcelain' ], this.#repoDir );

        return parseWorktreeList( stdout );
    }

    public async diff( name: string, options: { stat? : boolean } = {} ): Promise<string>
    {
        const targetPath = this.pathFor( name );
        const args = options.stat ? [ 'diff', '--stat' ] : [ 'diff' ];
        const { stdout } = await runGit( args, targetPath );

        return stdout;
    }

    public async remove( name: string, options: RemoveWorktreeOptions = {} ): Promise<void>
    {
        const targetPath = this.pathFor( name );
        const existing = ( await this.list() ).find( ( w ) => {return path.resolve( w.path ) === path.resolve( targetPath );} );
        const args = options.force
            ? [ 'worktree', 'remove', '--force', targetPath ]
            : [ 'worktree', 'remove', targetPath ];

        await runGit( args, this.#repoDir );

        if( options.deleteBranch && existing?.branch )
        {
            await runGit( [ 'branch', '-D', existing.branch ], this.#repoDir );
        }
    }
}
