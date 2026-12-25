import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { PathEscapeError, InvalidInputError } from '../core/error.js';
import { createTool, type Tool } from '../agent/tool.js';
import { ProcessManager } from './process-manager.js';
import type { WorkspaceToolsOptions } from './types.js';

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_COMMAND_TIMEOUT_MS = 60_000;

function resolveWorkspacePath( rootDir: string, relativePath: string ): string
{
    if( relativePath.includes( '\0' ) )
    {
        throw new PathEscapeError( relativePath, 'Path contains NUL byte' );
    }

    const base = path.resolve( rootDir );
    const full = path.resolve( base, relativePath );
    const rel = path.relative( base, full );
    const segments = rel.split( path.sep );

    if( path.isAbsolute( rel ) || segments.some( ( s ) => {return s === '..';} ) )
    {
        throw new PathEscapeError( relativePath, `Access denied: '${relativePath}' escapes workspace root` );
    }

    if( fs.existsSync( base ) && fs.existsSync( full ) )
    {
        const realBase = fs.realpathSync.native( base );
        const realFull = fs.realpathSync.native( full );
        const realRel = path.relative( realBase, realFull );

        if( path.isAbsolute( realRel ) || realRel.split( path.sep ).some( ( s ) => {return s === '..';} ) )
        {
            throw new PathEscapeError( relativePath, `Access denied: symlink '${relativePath}' escapes workspace root` );
        }

        return realFull;
    }

    return full;
}

export function createWorkspaceTools( rootDir: string, options: WorkspaceToolsOptions = {} ): Tool[]
{
    const base = path.resolve( rootDir );
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const processManager = new ProcessManager();

    const tools: Tool[] = [
        createTool<{ path : string, startLine? : number, endLine? : number }, string>( {
            name        : 'read_file',
            description : 'Read a UTF-8 text file inside the workspace.',
            parameters  : {
                type       : 'object',
                properties : {
                    path      : { type : 'string' },
                    startLine : { type : 'number' },
                    endLine   : { type : 'number' }
                },
                required : [ 'path' ]
            },
            execute : async ( args ) =>
            {
                const full = resolveWorkspacePath( base, args.path );
                const stat = await fsPromises.stat( full );

                if( stat.size > maxFileBytes )
                {
                    throw new InvalidInputError( `File '${args.path}' exceeds maxFileBytes (${stat.size} > ${maxFileBytes})` );
                }

                const content = await fsPromises.readFile( full, 'utf8' );

                if( args.startLine === undefined && args.endLine === undefined )
                {
                    return content;
                }

                const lines = content.split( '\n' );
                const start = Math.max( 0, ( args.startLine ?? 1 ) - 1 );
                const end = args.endLine !== undefined ? Math.min( lines.length, args.endLine ) : lines.length;

                return lines.slice( start, end ).join( '\n' );
            }
        } ),
        createTool<{ path : string, content : string, overwrite? : boolean }, string>( {
            name            : 'write_file',
            description     : 'Write a UTF-8 text file inside the workspace.',
            requireApproval : options.requireWriteApproval ?? false,
            parameters      : {
                type       : 'object',
                properties : {
                    path      : { type : 'string' },
                    content   : { type : 'string' },
                    overwrite : { type : 'boolean' }
                },
                required : [ 'path', 'content' ]
            },
            execute : async ( args ) =>
            {
                const full = resolveWorkspacePath( base, args.path );

                if( args.overwrite === false && fs.existsSync( full ) )
                {
                    throw new InvalidInputError( `File '${args.path}' already exists` );
                }

                await fsPromises.mkdir( path.dirname( full ), { recursive : true } );
                await fsPromises.writeFile( full, args.content, 'utf8' );

                return `wrote ${args.content.length} chars to ${args.path}`;
            }
        } ),
        createTool<{ path : string, target : string, replacement : string }, string>( {
            name            : 'edit_file',
            description     : 'Replace a unique exact text match inside a workspace file.',
            requireApproval : options.requireWriteApproval ?? false,
            parameters      : {
                type       : 'object',
                properties : {
                    path        : { type : 'string' },
                    target      : { type : 'string' },
                    replacement : { type : 'string' }
                },
                required : [ 'path', 'target', 'replacement' ]
            },
            execute : async ( args ) =>
            {
                const full = resolveWorkspacePath( base, args.path );
                const content = await fsPromises.readFile( full, 'utf8' );
                const firstIdx = content.indexOf( args.target );

                if( firstIdx === -1 )
                {
                    throw new InvalidInputError( `Target text not found in '${args.path}'` );
                }

                if( content.indexOf( args.target, firstIdx + 1 ) !== -1 )
                {
                    throw new InvalidInputError( `Target text appears multiple times in '${args.path}'; provide more context` );
                }

                const updated = `${content.slice( 0, firstIdx )}${args.replacement}${content.slice( firstIdx + args.target.length )}`;

                await fsPromises.writeFile( full, updated, 'utf8' );

                return `edited ${args.path}`;
            }
        } ),
        createTool<{ dir? : string, maxEntries? : number }, string[]>( {
            name        : 'list_files',
            description : 'List files inside a workspace directory.',
            parameters  : {
                type       : 'object',
                properties : {
                    dir        : { type : 'string' },
                    maxEntries : { type : 'number' }
                }
            },
            execute : async ( args ) =>
            {
                const targetDir = resolveWorkspacePath( base, args.dir ?? '.' );
                const maxEntries = args.maxEntries ?? 200;
                const entries = await fsPromises.readdir( targetDir, { withFileTypes : true } );

                return entries
                    .slice( 0, maxEntries )
                    .map( ( e ) => {return e.isDirectory() ? `${e.name}/` : e.name;} );
            }
        } ),
        createTool<{ query : string, dir? : string, maxResults? : number }, Array<{ file : string, line : number, text : string }>>( {
            name        : 'search_files',
            description : 'Search for a plain-text substring across workspace files.',
            parameters  : {
                type       : 'object',
                properties : {
                    query      : { type : 'string' },
                    dir        : { type : 'string' },
                    maxResults : { type : 'number' }
                },
                required : [ 'query' ]
            },
            execute : async ( args ) =>
            {
                const startDir = resolveWorkspacePath( base, args.dir ?? '.' );
                const maxResults = args.maxResults ?? 50;
                const hits: Array<{ file : string, line : number, text : string }> = [];

                const walk = async ( dir: string ): Promise<void> =>
                {
                    if( hits.length >= maxResults ){return;}

                    const entries = await fsPromises.readdir( dir, { withFileTypes : true } );

                    for( const entry of entries )
                    {
                        if( hits.length >= maxResults ){return;}

                        if( entry.name === '.git' || entry.name === 'node_modules' ){continue;}

                        const full = path.join( dir, entry.name );

                        if( entry.isDirectory() )
                        {
                            await walk( full );
                        }
                        else if( entry.isFile() )
                        {
                            const stat = await fsPromises.stat( full );

                            if( stat.size > maxFileBytes ){continue;}

                            const text = await fsPromises.readFile( full, 'utf8' );
                            const lines = text.split( '\n' );

                            for( let i = 0; i < lines.length; i++ )
                            {
                                if( lines[ i ]!.includes( args.query ) )
                                {
                                    hits.push( {
                                        file : path.relative( base, full ),
                                        line : i + 1,
                                        text : lines[ i ]!
                                    } );

                                    if( hits.length >= maxResults ){return;}
                                }
                            }
                        }
                    }
                };

                await walk( startDir );

                return hits;
            }
        } )
    ];

    if( options.allowShell )
    {
        tools.push(
            createTool<{ command : string, timeoutMs? : number }, unknown>( {
                name            : 'run_command',
                description     : 'Run a shell command inside the workspace root.',
                requireApproval : options.requireCommandApproval ?? true,
                parallelSafe    : false,
                parameters      : {
                    type       : 'object',
                    properties : {
                        command   : { type : 'string' },
                        timeoutMs : { type : 'number' }
                    },
                    required : [ 'command' ]
                },
                execute : async ( args, _ctx, runOpts ) =>
                {
                    return processManager.exec( args.command, {
                        cwd       : base,
                        timeoutMs : args.timeoutMs ?? options.maxCommandTimeoutMs ?? DEFAULT_MAX_COMMAND_TIMEOUT_MS,
                        signal    : runOpts?.signal
                    } );
                }
            } )
        );
    }

    return tools;
}
