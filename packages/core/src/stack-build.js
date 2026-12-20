import * as fsSync from 'node:fs';
import path from 'node:path';

export function getStackRuntime(manifest) {
  return manifest?.runtime || manifest?.mcp?.runtime || 'node';
}

export function getStackCommand(manifest) {
  let command = manifest?.command;

  if (!command || command.length === 0) {
    if (manifest?.mcp?.command) {
      const mcpCmd = manifest.mcp.command;
      const mcpArgs = manifest.mcp.args || [];
      command = [mcpCmd, ...mcpArgs];
    }
  }

  return command;
}

export function getNodeProjectInfo(stackPath) {
  const candidates = [stackPath, path.join(stackPath, 'node')];

  for (const root of candidates) {
    const packageJsonPath = path.join(root, 'package.json');
    if (!fsSync.existsSync(packageJsonPath)) continue;

    try {
      const content = fsSync.readFileSync(packageJsonPath, 'utf-8');
      const packageJson = JSON.parse(content);
      return { root, packageJsonPath, packageJson };
    } catch (error) {
      return { root, packageJsonPath, error: error.message };
    }
  }

  return null;
}

/**
 * Find a stack entry point from its command
 * @returns {{ entryArg: string|null, entryPath: string|null, error?: string }}
 */
function getStackEntryPoint(stackPath, manifest) {
  const command = getStackCommand(manifest);
  if (!command || command.length === 0) {
    return { entryArg: null, entryPath: null, error: 'No command defined in manifest' };
  }

  // Skip these - they're runtime commands or npx runners, not files
  const skipCommands = [
    'node', 'python', 'python3', 'npx', 'deno', 'bun',
    'tsx', 'ts-node', 'tsm', 'esno', 'esbuild-register', // TypeScript runners
    '-y', '--yes', // npx flags
  ];

  // Find file entry points (paths with extensions or containing /)
  const fileExtensions = ['.js', '.ts', '.mjs', '.cjs', '.py', '.mts', '.cts'];

  for (const arg of command) {
    if (skipCommands.includes(arg)) continue;
    if (arg.startsWith('-')) continue; // skip flags

    // Check if this looks like a file path (has extension or contains /)
    const looksLikeFile = fileExtensions.some(ext => arg.endsWith(ext)) || arg.includes('/');
    if (!looksLikeFile) continue;

    // This should be the entry point file
    const resolved = resolveContainedStackPath(stackPath, arg);
    if (resolved.error) return { entryArg: arg, entryPath: null, error: resolved.error };
    return { entryArg: arg, entryPath: resolved.path };
  }

  return { entryArg: null, entryPath: null }; // No file args found, assume command is valid
}

function resolveContainedStackPath(stackPath, value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\0') ||
    path.isAbsolute(value)
  ) {
    return { error: `Stack command path must be relative to the installed package: ${value}` };
  }
  const root = path.resolve(stackPath);
  const candidate = path.resolve(root, value);
  if (candidate === root || !candidate.startsWith(`${root}${path.sep}`)) {
    return { error: `Stack command path escapes the installed package: ${value}` };
  }
  return { path: candidate };
}

export function validateExternalStackCommand(stackPath, manifest) {
  const entryPoint = getStackEntryPoint(stackPath, manifest);
  if (entryPoint.error) return { valid: false, error: entryPoint.error };
  if (!entryPoint.entryPath) {
    return {
      valid: false,
      error: 'External stack command must reference an entry file inside the pinned package',
    };
  }
  const relativeEntry = path.relative(path.resolve(stackPath), entryPoint.entryPath);
  const rootSegment = relativeEntry.split(path.sep)[0];
  if (rootSegment === 'runs' || rootSegment === 'outputs') {
    return {
      valid: false,
      error: `External stack command cannot use mutable install state as its entry point: ${entryPoint.entryArg}`,
    };
  }
  return { valid: true, entryPath: entryPoint.entryPath };
}

/**
 * Validate that a stack's entry point exists
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateStackEntryPoint(stackPath, manifest) {
  const runtime = getStackRuntime(manifest);

  // Binary stacks: validate binary exists and is executable
  if (runtime === 'binary') {
    const command = getStackCommand(manifest);
    if (!command || command.length === 0) {
      return { valid: false, error: 'Binary stack has no command' };
    }
    const binName = command[0].replace(/^\.\//, '');
    const resolved = resolveContainedStackPath(stackPath, binName);
    if (resolved.error) return { valid: false, error: resolved.error };
    const binaryPath = resolved.path;
    if (!fsSync.lstatSync(binaryPath, { throwIfNoEntry: false })?.isFile()) {
      return { valid: false, error: `Binary not found: ${command[0]}` };
    }
    if (process.platform !== 'win32') {
      const stats = fsSync.statSync(binaryPath);
      if ((stats.mode & 0o111) === 0) {
        return { valid: false, error: `Binary not executable: ${command[0]}` };
      }
    }
    return { valid: true };
  }

  const entryPoint = getStackEntryPoint(stackPath, manifest);

  if (entryPoint.error) {
    return { valid: false, error: entryPoint.error };
  }

  if (!entryPoint.entryPath) {
    return { valid: true };
  }

  if (!fsSync.lstatSync(entryPoint.entryPath, { throwIfNoEntry: false })?.isFile()) {
    return { valid: false, error: `Entry point not found: ${entryPoint.entryArg}` };
  }

  return { valid: true };
}

export async function buildStackEntry(stackPath, manifest, options = {}) {
  const {
    allowScripts = true,
    force = false,
    nodeProject,
    npmCommand,
    runBuildCommand,
    verbose = false,
  } = options;
  const runtime = getStackRuntime(manifest);

  if (runtime !== 'node') {
    return { built: false, reason: 'Non-node runtime' };
  }

  const entryPoint = getStackEntryPoint(stackPath, manifest);
  if (entryPoint.error) {
    return { built: false, reason: entryPoint.error };
  }

  if (
    !entryPoint.entryPath ||
    (fsSync.existsSync(entryPoint.entryPath) && !force)
  ) {
    return { built: false, reason: 'Entry point already present' };
  }

  const project = nodeProject || getNodeProjectInfo(stackPath);
  if (!project) {
    return { built: false, reason: 'No package.json' };
  }

  if (project.error) {
    throw new Error(`Failed to read package.json: ${project.error}`);
  }

  if (!project.packageJson?.scripts?.build) {
    return { built: false, reason: 'No build script' };
  }

  if (!allowScripts) {
    throw new Error(
      'External stack build scripts are disabled by default; review the pinned source and rerun with --allow-scripts'
    );
  }

  options.onBuild?.();

  try {
    runBuildCommand(npmCommand, ['run', 'build'], {
      cwd: project.root,
      stdio: verbose ? 'inherit' : 'pipe',
    });
  } catch (buildError) {
    const stderr = buildError.stderr?.toString() || '';
    const stdout = buildError.stdout?.toString() || '';
    const output = stderr || stdout || buildError.message;
    throw new Error(`Build failed:\n${output}`);
  }

  return { built: true };
}
