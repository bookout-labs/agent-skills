#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, normalize as normalizePath, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

export const rubric = JSON.parse(readFileSync(new URL("./rubric.json", import.meta.url), "utf8"));
const catalog = new Map(rubric.probes.map((probe) => [probe.id, probe]));
const jsPath = /\.[cm]?[jt]sx?$/i;
const testPath = /(?:^|\/)(?:tests?|__tests__|e2e)\/|\.(?:test|spec|browser|e2e)\.[cm]?[jt]sx?$/i;
const fixturePath = /(?:^|\/)(?:fixtures?|__fixtures__|mocks|samples)\//;
const apiPath = /^\/(?:api\/|auth\/|jobs\/|intake\/|compare\/|\.well-known\/|health$)/;
const writeMethod = /^(?:POST|PUT|PATCH)$/;
const mutationName = /(?:creat|send|pay|dispatch|submit|new|invit|charg|publish|confirm|save|record|claim|complete|apply|promot|order|upload|book|deliver)/i;
const functionType = /^(?:Function(?:Declaration|Expression)|ArrowFunctionExpression)$/;
const decisionDepth = new Set(["IfStatement", "ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement", "SwitchStatement", "CatchClause", "ConditionalExpression"]);
const loopNodes = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const declarationPath = /\.d\.[cm]?ts$/;
const sqlWrite = /\b(?:insert\s+into|update\s+[\w."]+\s+(?:\w+\s+)?set|delete\s+from|merge\s+into|truncate\s+)\b/i;
const boundedSql = /\b(?:limit|fetch\s+(?:first|next))\b|\bselect\s+(?:distinct\s+)?(?:count|exists|sum|min|max|avg|jsonb?_agg|array_agg)\s*\(|\bwhere\s+(?:\w+\.)?"?id"?\s*=|\bgroup\s+by\b.*\blimit\b/is;
const netCalls = /^(?:fetch|sendEmail|sendWebhook|generateText|streamText|requestEmail|postWebhook)$/;
const quote = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const normalize = (value) => value.trim().replace(/\s+/g, " ");
const head = (value) => value.split(".").at(-1);
function plain(value) {
  const text = value?.trim();
  const delimiter = text?.[0];
  if (delimiter !== '"' && delimiter !== "'" && delimiter !== "`") return undefined;
  const result = text.match(/^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\[\s\S]|[^`\\])*)`)$/s)?.slice(1).find((part) => part !== undefined);
  return delimiter === "`" && /(?<!\\)\$\{/.test(result ?? "") ? undefined : result;
}
const item = (path, line) => ({ path, line });
const wordList = (names) => new RegExp(`(?:^|[^\\w$])(?:${names.map(quote).join("|") || "(?!)"})(?![\\w$])`);
const callList = (names) => new RegExp(`(?:^|[^\\w$])(?:${names.map(quote).join("|") || "(?!)"})\\s*(?:<[^;{}]*>)?\\s*\\(`);
const globCache = new Map();
const configKeys = new Set([...Object.keys(rubric.defaults), "probes", "scoring", "sessionRouters"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function matches(path, globs) {
  return globs.some((glob) => {
    if (!globCache.has(glob)) {
      const pattern = glob.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => {
        if (part === "**/") return "(?:.*/)?";
        if (part === "**") return ".*";
        if (part === "*") return "[^/]*";
        if (part === "?") return "[^/]";
        return quote(part);
      }).join("");
      globCache.set(glob, new RegExp(`^${pattern}$`));
    }
    return globCache.get(glob).test(path);
  });
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read JSON at ${path}: ${error.message}`);
  }
}

function loadConfig(root, path, overrides) {
  const local = resolve(root, ".code-audit.json");
  let file = path && resolve(path);
  if (!file) {
    try {
      if (lstatSync(local).isFile()) file = local;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const input = { ...(file ? readJson(file) : {}), ...overrides };
  const config = structuredClone(rubric.defaults);
  config.scoring = structuredClone(rubric.scoring);
  config.probes = Object.fromEntries(rubric.probes.map((probe) => [probe.id, structuredClone(probe)]));
  for (const [key, value] of Object.entries(input)) {
    if (!configKeys.has(key)) throw new Error(`Unknown config key ${key}`);
    if (key === "sessionRouters") {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new Error("Expected sessionRouters to be an array of strings");
      continue;
    }
    if (key === "probes") {
      if (!isObject(value)) throw new Error("Expected probes to be an object");
      for (const [id, settings] of Object.entries(value)) {
        if (!catalog.has(id) || !isObject(settings)) throw new Error(`Invalid probe override ${id}`);
        if (Object.keys(settings).some((name) => !["severity", "thresholds", "ignore"].includes(name))) throw new Error(`Unknown setting for ${id}`);
        const entry = config.probes[id];
        if (settings.severity !== undefined) {
          if (!Object.hasOwn(rubric.scoring.deductions, settings.severity)) throw new Error(`Invalid severity for ${id}`);
          entry.severity = settings.severity;
        }
        if (settings.ignore !== undefined) {
          if (!Array.isArray(settings.ignore) || settings.ignore.some((glob) => typeof glob !== "string")) throw new Error(`Invalid ignores for ${id}`);
          config.ignore[id] = settings.ignore;
        }
        for (const [threshold, number] of Object.entries(settings.thresholds ?? {})) {
          if (!Object.hasOwn(entry.thresholds, threshold) || !Number.isFinite(number) || number < 0) throw new Error(`Invalid threshold ${id}.${threshold}`);
          entry.thresholds[threshold] = number;
        }
      }
      continue;
    }
    if (Array.isArray(config[key])) {
      if (!Array.isArray(value)) throw new Error(`Expected ${key} to be an array`);
      if (key === "overlappingLibraries" ? value.some((group) => !Array.isArray(group) || group.some((entry) => typeof entry !== "string")) : value.some((entry) => typeof entry !== "string")) {
        throw new Error(`Invalid entries in ${key}`);
      }
      config[key] = value;
    } else if (isObject(config[key])) {
      if (!isObject(value)) throw new Error(`Expected ${key} to be an object`);
      config[key] = { ...config[key], ...value };
    } else {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${key}`);
      config[key] = value;
    }
  }
  for (const section of ["subsystems", "ignore", "heavyClientLibraries"]) {
    for (const [key, globs] of Object.entries(config[section])) {
      if (!Array.isArray(globs) || globs.some((glob) => typeof glob !== "string")) throw new Error(`Expected ${section}.${key} to contain globs`);
    }
  }
  for (const field of ["deductions", "caps"]) {
    config.scoring[field] = { ...rubric.scoring[field], ...config.scoring[field] };
    if (Object.values(config.scoring[field]).some((value) => !Number.isFinite(value) || value < 0 || value > config.scoring.scale)) throw new Error(`Invalid scoring.${field}`);
  }
  if (!Number.isFinite(config.scoring.scale) || config.scoring.scale <= 0 || !Array.isArray(config.scoring.grades)
    || !config.scoring.grades.length || config.scoring.grades.some(({ grade, min_pct }) => typeof grade !== "string" || !Number.isFinite(min_pct))) {
    throw new Error("Invalid scoring scale or grades");
  }
  return config;
}

const lexPattern = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|===|!==|=>|\?\.|\?\?|&&|\|\||\+\+|--|[=!<>+*/-]=|[^\s]/g;
const pairs = { "(": ")", "{": "}", "[": "]" };
const controlCalls = new Set(["if", "for", "while", "switch", "catch", "with", "function"]);
const regexCanFollow = (value) => /^(?:[=(:,;!{?]|return|=>|\[)$/.test(value ?? "=");
const regexLiteral = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/[a-z]*/i;

function readTemplate(source, start) {
  const expressions = [];
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") { i++; continue; }
    if (source[i] === "`") return { end: i + 1, expressions };
    if (source[i] !== "$" || source[i + 1] !== "{") continue;
    const lexer = new RegExp(lexPattern);
    const expressionStart = i + 2;
    lexer.lastIndex = expressionStart;
    let depth = 1;
    let previous;
    for (let match; depth && (match = lexer.exec(source));) {
      const value = match[0];
      if (value === "{") depth++;
      if (value === "}") depth--;
      if (value === "`") {
        const nested = readTemplate(source, match.index);
        if (!nested) return null;
        lexer.lastIndex = nested.end;
      }
      if (value === "/" && regexCanFollow(previous)) {
        const literal = source.slice(match.index).match(regexLiteral)?.[0];
        if (literal) lexer.lastIndex = match.index + literal.length;
      }
      if (!/^\/[/\*]/.test(value)) previous = value;
    }
    if (depth) return null;
    i = lexer.lastIndex - 1;
    expressions.push({ start: expressionStart, end: i, text: source.slice(expressionStart, i).trim() });
  }
  return null;
}

function tokenize(source, parserComments, regexLiterals) {
  const comments = [];
  const tokens = [];
  const stack = [];
  const lexer = new RegExp(lexPattern);
  let commentIndex = 0;
  let regexIndex = 0;
  for (let match; (match = lexer.exec(source));) {
    const start = match.index;
    while (parserComments?.[commentIndex]?.end <= start) commentIndex++;
    while (regexLiterals?.[regexIndex]?.end <= start) regexIndex++;
    if (parserComments?.[commentIndex]?.start <= start) continue;
    if (regexLiterals?.[regexIndex]?.start <= start) continue;
    const value = match[0];
    const end = start + value.length;
    if (!parserComments && /^\/[/\*]/.test(value)) {
      comments.push({ start, end, value: value.slice(2, value[1] === "*" ? -2 : undefined) });
      continue;
    }
    if (!parserComments && value === "/" && regexCanFollow(tokens.at(-1)?.value)) {
      const literal = source.slice(start).match(regexLiteral)?.[0];
      if (literal) {
        regexLiterals ??= [];
        regexLiterals.push({ start, end: start + literal.length });
        continue;
      }
    }
    const token = { value, start, end, pair: -1 };
    if (value === "`") {
      const template = readTemplate(source, start);
      if (template) {
        token.end = lexer.lastIndex = template.end;
        token.value = source.slice(start, token.end);
        token.expressions = template.expressions;
      }
    }
    if (value in pairs) stack.push(tokens.length);
    if (value === pairs[tokens[stack.at(-1)]?.value]) {
      token.pair = stack.pop();
      tokens[token.pair].pair = tokens.length;
    }
    tokens.push(token);
  }
  return { tokens, comments: parserComments ?? comments };
}

function walkAst(ast, visit) {
  const stack = [{ node: ast, parent: null, owner: null, depth: 0, loop: null }];
  while (stack.length) {
    const { node, parent, owner, depth, loop } = stack.pop();
    let next = { owner, depth, loop };
    if (functionType.test(node.type)) {
      next = { owner: { node, parent, maxDepth: 0, complexity: 0 }, depth: 0, loop: null };
    } else if (owner && decisionDepth.has(node.type)) {
      const elseIf = node.type === "IfStatement" && parent?.type === "IfStatement" && parent.alternate === node;
      const inner = elseIf ? depth : depth + 1;
      owner.maxDepth = Math.max(owner.maxDepth, inner);
      owner.complexity += elseIf ? 1 : depth + 1;
      next = { owner, depth: inner, loop };
    }
    if (owner && (node.type === "LogicalExpression" && node.operator !== parent?.operator)) owner.complexity++;
    if (loopNodes.has(node.type)) next.loop = node;
    visit(node, parent, next.owner, next.loop);
    for (const value of Object.values(node)) {
      if (value?.type) stack.push({ node: value, parent: node, ...next });
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child?.type) stack.push({ node: child, parent: node, ...next });
        }
      }
    }
  }
}

function atOffset(records, offset, getOffset = (record) => record.start) {
  let low = 0;
  let high = records.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (getOffset(records[middle]) < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function fallbackRegions(tokens) {
  const functions = [];
  const loops = [];
  const controls = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value === "=>" || token.value === "function") {
      const arrow = token.value === "=>";
      let bodyIndex = i + 1;
      let startIndex = i;
      let paramEnd = i - 1;
      if (arrow) {
        if (tokens[paramEnd]?.value !== ")") {
          for (let cursor = paramEnd; cursor >= Math.max(0, paramEnd - 12); cursor--) {
            if (tokens[cursor].value === ")" && tokens[cursor + 1]?.value === ":") {
              paramEnd = cursor;
              break;
            }
            if (["=", ";", "{", "=>"].includes(tokens[cursor].value)) break;
          }
        }
        startIndex = tokens[paramEnd]?.pair >= 0 ? tokens[paramEnd].pair : paramEnd;
      } else {
        while (tokens[bodyIndex] && tokens[bodyIndex].value !== "(" && bodyIndex - i < 30) bodyIndex++;
        paramEnd = tokens[bodyIndex]?.pair ?? -1;
        bodyIndex = paramEnd + 1;
        while (tokens[bodyIndex] && tokens[bodyIndex].value !== "{" && bodyIndex - paramEnd < 16) bodyIndex++;
      }
      const body = tokens[bodyIndex];
      if (!body || paramEnd < 0 || startIndex < 0) continue;
      let endIndex = body.pair > bodyIndex ? body.pair : bodyIndex;
      if (body.value !== "{") {
        while (tokens[endIndex + 1] && ![")", "}", "]", ",", ";"].includes(tokens[endIndex + 1].value)) {
          endIndex++;
          if (tokens[endIndex].pair > endIndex) endIndex = tokens[endIndex].pair;
        }
      }
      if (endIndex < bodyIndex) continue;
      const nameIndex = !arrow ? i + 1 : tokens[startIndex - 1]?.value === "=" ? startIndex - 2 : startIndex - 3;
      const name = /^[\w$]+$/.test(tokens[nameIndex]?.value ?? "") ? tokens[nameIndex].value : "";
      const paramOpen = tokens[paramEnd].pair;
      const parameters = paramOpen >= 0 && tokens[paramOpen].value === "("
        ? argumentRanges(tokens, paramOpen, paramEnd)
        : [{ start: tokens[startIndex].start, end: tokens[paramEnd].end }];
      functions.push({
        start: tokens[startIndex].start,
        end: tokens[endIndex].end,
        bodyStart: body.start,
        bodyEnd: tokens[endIndex].end,
        paramsEnd: tokens[paramEnd].end,
        parameters,
        name,
        maxDepth: 0,
        complexity: 0,
      });
    }
    if (token.value === "?" && tokens[i + 1]?.value !== ":") {
      let hasColon = false;
      let end = i + 1;
      for (; end < tokens.length; end++) {
        const part = tokens[end];
        if ([";", ",", ")", "]", "}"].includes(part.value)) break;
        if (part.value === ":") hasColon = true;
        if (part.pair > end) end = part.pair;
      }
      if (hasColon) controls.push({ start: token.start, end: tokens[end - 1].end });
    }
    if (!["if", "for", "while", "switch", "catch", "do"].includes(token.value) || tokens[i - 1]?.value === ".") continue;
    const next = tokens[i + 1];
    const body = next?.value === "(" && next.pair >= 0 ? tokens[next.pair + 1] : next;
    if (!body) continue;
    const end = body.value === "{" && body.pair >= 0 ? tokens[body.pair].end : body.end;
    const range = { start: token.start, end, bodyStart: body.start, header: next?.value === "(" ? next.end : undefined };
    controls.push(range);
    if (["for", "while", "do"].includes(token.value)) loops.push(range);
  }
  const active = [];
  const owners = covering(functions, controls);
  for (const control of controls) {
    while (active.length && active.at(-1).end <= control.start) active.pop();
    const owner = owners.get(control);
    if (owner && control.start >= owner.bodyStart) {
      const depth = active.filter((entry) => owners.get(entry) === owner).length + 1;
      owner.maxDepth = Math.max(owner.maxDepth, depth);
      owner.complexity += depth;
    }
    active.push(control);
  }
  return { functions, loops };
}

function covering(ranges, records) {
  const ordered = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
  const active = [];
  const result = new Map();
  let cursor = 0;
  for (const record of [...records].sort((a, b) => a.start - b.start)) {
    while (cursor < ordered.length && ordered[cursor].start <= record.start) active.push(ordered[cursor++]);
    while (active.length && active.at(-1).end <= record.start) active.pop();
    if (active.length) result.set(record, active.at(-1));
  }
  return result;
}

function argumentRanges(tokens, open, close) {
  const args = [];
  for (let first = open + 1, cursor = first; cursor <= close; cursor++) {
    if (cursor === close || tokens[cursor].value === ",") {
      if (cursor > first) args.push({ start: tokens[first].start, end: tokens[cursor - 1].end, first, last: cursor - 1 });
      first = cursor + 1;
    } else if (tokens[cursor].pair > cursor) {
      cursor = tokens[cursor].pair;
    }
  }
  return args;
}

function scanCalls(tokens) {
  const calls = [];
  const byClose = new Map();
  for (const [i, token] of tokens.entries()) {
    if (token.value !== "(" || token.pair < 0) continue;
    let nameIndex = i - 1;
    if (tokens[nameIndex]?.value === "?.") nameIndex--;
    if (tokens[nameIndex]?.value === ">") {
      let angle = 1;
      for (let t = nameIndex - 1; t >= 0 && t >= nameIndex - 240; t--) {
        if (tokens[t].pair >= 0 && tokens[t].pair < t) {
          t = tokens[t].pair;
          continue;
        }
        if (tokens[t].value === ">") angle++;
        if (tokens[t].value === "<" && --angle === 0) {
          nameIndex = t - 1;
          break;
        }
        if ([";", "=>"].includes(tokens[t].value)) break;
      }
    }
    const name = tokens[nameIndex]?.value;
    if (!/^[A-Za-z_$][\w$]*$/.test(name ?? "") || controlCalls.has(name) && ![".", "?."].includes(tokens[nameIndex - 1]?.value)) continue;
    const close = token.pair;
    if (tokens[close + 1]?.value === "{" || tokens[nameIndex - 1]?.value === "function") continue;
    let root = nameIndex;
    let previous;
    while ([".", "?."].includes(tokens[root - 1]?.value)) {
      const receiver = tokens[root - 2];
      if (receiver?.value === ")") {
        previous = byClose.get(root - 2);
        root = previous?.root ?? Math.max(0, receiver.pair);
        break;
      }
      if (!receiver || !/^[\w$]+$/.test(receiver.value)) break;
      root -= 2;
    }
    const args = argumentRanges(tokens, i, close);
    const call = {
      name, root, open: i, close, args, previous, tokens,
      path: tokens.slice(previous ? nameIndex : root, nameIndex + 1).map((part) => part.value).join(""),
      start: tokens[root].start, end: tokens[close].end, at: tokens[nameIndex].start,
    };
    if (previous) previous.next = call;
    calls.push(call);
    byClose.set(close, call);
  }
  return calls;
}

function returnExpression(fn) {
  const body = fn.body.trim();
  return body.startsWith("{") ? body.match(/^\{\s*return\s+([\s\S]*?)\s*;?\s*\}$/)?.[1] : body.trim().replace(/;$/, "");
}

function scopedCalls(file, range) {
  return file.calls.filter((call) => nestedIn(range, call));
}

function isConstructor(call, name) {
  return call.name === name && call.tokens[call.root - 1]?.value === "new";
}

function isPureBarrel(program) {
  return program.body.length > 0 && program.body.every((node) => node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration" && node.source);
}

function exportedFunctions(program) {
  const names = new Set();
  for (const node of program.body) {
    if (!["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(node.type) || node.source || node.exportKind === "type") continue;
    const declaration = node.declaration;
    if (declaration?.id?.name) names.add(declaration.id.name);
    if (declaration?.type === "Identifier") names.add(declaration.name);
    for (const entry of declaration?.declarations ?? []) {
      if (entry.id?.name) names.add(entry.id.name);
    }
    for (const specifier of node.specifiers ?? []) {
      if (specifier.local?.name) names.add(specifier.local.name);
    }
  }
  return names;
}

function operandName(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed) return node.property.name;
  if (node.type === "CallExpression" && /^(?:Number|parseFloat)$/.test(node.callee.name ?? "") && node.arguments[0]) return operandName(node.arguments[0]);
  return "";
}

function moneyOperands(node) {
  const operands = [node.left, node.right];
  if (operands.some((operand) => operand.type === "TemplateLiteral" || operand.type === "Literal" && typeof operand.value !== "number")) return null;
  const names = operands.map(operandName).filter(Boolean);
  return names.some(monetary) ? names : null;
}

function sourceFacts(file, parser) {
  let parsed;
  if (parser) {
    try {
      const result = parser.parseSync(file.path, file.source);
      if (!result.errors.length && result.program) parsed = result;
    } catch {
      // The tokenizer still inventories source the optional parser cannot read.
    }
  }
  const regexLiterals = [];
  const templateExpressions = [];
  const catches = [];
  const returns = new Map();
  const moneyArithmetic = [];
  let functions = [];
  let loops = [];
  if (parsed) {
    walkAst(parsed.program, (node, parent, owner) => {
      if (functionType.test(node.type) && node.body) {
        const name = node.id?.name ?? parent?.id?.name ?? parent?.key?.name ?? "";
        functions.push({ start: node.start, end: node.end, bodyStart: node.body.start, bodyEnd: node.body.end, paramsEnd: node.params.at(-1)?.end ?? node.body.start, parameters: node.params, name, owner });
      }
      if (loopNodes.has(node.type)) loops.push({ start: node.start, end: node.end, bodyStart: node.body.start });
      if (node.type === "TemplateLiteral") templateExpressions.push(...node.expressions);
      if (node.type === "CatchClause") catches.push({
        start: node.start, end: node.end, bodyStart: node.body.start, param: node.param?.name,
        tryStart: parent.block.start, tryEnd: parent.block.end, statements: node.body.body,

      });
      if (node.type === "ReturnStatement" && node.argument && owner) {
        if (!returns.has(owner.node.start)) returns.set(owner.node.start, []);
        returns.get(owner.node.start).push(node.argument);
      }
      if (node.regex) regexLiterals.push(node);
      if (["BinaryExpression", "AssignmentExpression"].includes(node.type) && /^[-+*/]=?$/.test(node.operator)) {
        const names = moneyOperands(node);
        if (names) moneyArithmetic.push({ start: node.start, names, operator: node.operator });
      }
    });
    regexLiterals.sort((a, b) => a.start - b.start);
  }
  const { tokens, comments } = tokenize(file.source, parsed?.comments, regexLiterals);
  if (!parsed) ({ functions, loops } = fallbackRegions(tokens));
  const calls = scanCalls(tokens);
  function scanExpression(start, end) {
    const inside = tokenize(file.source.slice(start, end)).tokens;
    for (const token of inside) {
      token.start += start;
      token.end += start;
    }
    calls.push(...scanCalls(inside));
    if (!parsed) {
      for (const token of inside) {
        for (const expression of token.expressions ?? []) scanExpression(start + expression.start, start + expression.end);
      }
    }
  }
  if (parsed) {
    for (const { start, end } of templateExpressions) scanExpression(start, end);
  } else {
    for (const token of tokens) {
      for (const { start, end } of token.expressions ?? []) scanExpression(start, end);
    }
    for (const [index, token] of tokens.entries()) {
      if (token.value !== "catch" || tokens[index - 1]?.value !== "}") continue;
      const param = tokens[index + 1];
      const body = tokens[param?.value === "(" ? param.pair + 1 : index + 1];
      const previous = tokens[index - 1];
      if (body?.value !== "{" || body.pair < 0) continue;
      catches.push({
        start: token.start, end: tokens[body.pair].end, bodyStart: body.start,
        param: param?.value === "(" ? tokens[index + 2]?.value : undefined,
        tryStart: tokens[previous.pair]?.start ?? previous.start, tryEnd: previous.end,
      });
    }
  }
  calls.sort((a, b) => a.at - b.at);
  if (!parsed) {
    const keywords = tokens.filter((token) => token.value === "return");
    const owners = covering(functions, keywords);
    for (const token of keywords) {
      const fn = owners.get(token);
      if (!fn) continue;
      const index = atOffset(tokens, token.start) + 1;
      const first = tokens[index];
      if (!first || /\n/.test(file.source.slice(token.end, first.start))) continue;
      let end = index;
      for (; end < tokens.length && tokens[end].start < fn.bodyEnd; end++) {
        if ([";", "}"].includes(tokens[end].value)) break;
        if (end > index && /\n/.test(file.source.slice(tokens[end - 1].end, tokens[end].start)) && /^(?:return|const|let|if)$/.test(tokens[end].value)) break;
        if (tokens[end].pair > end) end = tokens[end].pair;
      }
      if (end <= index) continue;
      if (!returns.has(fn.start)) returns.set(fn.start, []);
      returns.get(fn.start).push({ start: first.start, end: tokens[end - 1].end });
    }
  }
  const catchOwners = covering(functions, catches);
  for (const entry of catches) entry.fn = catchOwners.get(entry);
  for (const fn of functions) {
    fn.maxDepth = fn.owner?.maxDepth ?? fn.maxDepth;
    fn.complexity = fn.owner?.complexity ?? fn.complexity;
    delete fn.owner;
  }
  const functionIndex = covering(functions, calls);
  const loopIndex = covering(loops, calls);
  for (const call of calls) {
    call.fn = functionIndex.get(call);
    call.loop = loopIndex.get(call);
  }
  let cursor = 0;
  const fragments = [];
  for (const comment of comments) {
    fragments.push(file.source.slice(cursor, comment.start), file.source.slice(comment.start, comment.end).replace(/[^\r\n]/g, " "));
    cursor = comment.end;
  }
  fragments.push(file.source.slice(cursor));
  file.code = fragments.join("");
  for (const fn of functions) {
    fn.body = file.code.slice(fn.bodyStart, fn.bodyEnd);
    fn.returns = (returns.get(fn.start) ?? []).map(({ start, end }) => file.code.slice(start, end));
    fn.params = file.code.slice(fn.start, fn.paramsEnd);
    fn.parameters = fn.parameters.map(({ start, end }) => file.code.slice(start, end));
  }
  for (const call of calls) {
    for (const arg of call.args) arg.text = file.code.slice(arg.start, arg.end);
  }
  Object.assign(file, {
    tokens, comments, functions, calls, loops, catches, moneyArithmetic, regexLiterals,
    pureBarrel: parsed ? isPureBarrel(parsed.program) : undefined,
    exportedNames: parsed ? exportedFunctions(parsed.program) : undefined,
    parser: parsed ? "oxc-parser" : "tokenizer",
  });
}

function lineStarts(source) {
  const starts = [0];
  for (const newline of source.matchAll(/\n/g)) starts.push(newline.index + 1);
  return starts;
}

function makeFile(path, source, parser, config = rubric.defaults) {
  const starts = lineStarts(source);
  const file = {
    path, source, code: source, lineStarts: starts, line: (offset) => atOffset(starts, Math.max(0, offset) + 1, (value) => value), test: testPath.test(path),
    fixture: fixturePath.test(path) || matches(path, config.fixturePaths),
  };
  file.js = jsPath.test(path) && !declarationPath.test(path);
  if (file.js) sourceFacts(file, parser);
  return file;
}

async function targetParser(root, warnings) {
  const modules = resolve(root, "node_modules");
  let entry;
  try {
    entry = createRequire(resolve(root, "package.json")).resolve("oxc-parser", { paths: [root] });
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") warnings.push({ code: "parser_unavailable", message: "The target oxc-parser could not be resolved." });
    return null;
  }
  if (!entry.startsWith(modules + "/") && !entry.startsWith(realpathIfPresent(modules) + "/")) return null;
  try {
    const module = await import(pathToFileURL(entry).href);
    const parser = module.parseSync ? module : module.default;
    if (typeof parser?.parseSync === "function") return parser;
  } catch {
    // Missing native bindings are normal on platforms unsupported by the target package.
  }
  warnings.push({ code: "parser_unavailable", message: "The target oxc-parser could not load. Tokenizer coverage is approximate." });
  return null;
}

function realpathIfPresent(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function scanRepository(root, config, parser, warnings, omit) {
  const files = new Map();
  const paths = new Set();
  const pending = [""];
  while (pending.length) {
    const directory = pending.pop();
    const entries = readdirSync(resolve(root, directory), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      const absolute = resolve(root, path);
      if (entry.isDirectory()) {
        if (!matches(entry.name, config.skipDirectories) && !matches(path, config.skipDirectories) && !matches(path, config.skipPaths)) pending.push(path);
        continue;
      }
      if (!entry.isFile() || omit.has(absolute)) continue;
      paths.add(path);
      if (matches(path, config.skipPaths)) continue;
      if (!jsPath.test(path) && !/\.(?:html?|css|sql|md|tla)$/i.test(path) && basename(path) !== "package.json" && !matches(path, config.featureMapPaths)) continue;
      if (path === ".code-audit.json") continue;
      if (statSync(absolute).size > config.maxFileBytes) {
        warnings.push({ code: "oversized_source", path, message: "File exceeds maxFileBytes." });
        continue;
      }
      files.set(path, makeFile(path, readFileSync(absolute, "utf8"), parser, config));
    }
  }
  return { files: new Map([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), paths };
}

function chain(call) {
  const calls = [];
  while (call.previous) call = call.previous;
  while (call) {
    calls.push(call);
    call = call.next;
  }
  return calls;
}

function localScope(file, call) {
  return call.fn?.body ?? file.code;
}

function atCall(file, call) {
  return file.code.slice(call.start, call.end);
}

function hasCalls(text, names) {
  return callList(names).test(text);
}

function handlerBody(file, arg, follow = true) {
  if (!arg) return "";
  const name = arg.text.trim().match(/^([\w$]+)(?:\s*\(|$)/)?.[1];
  if (follow && name) return file.functions?.find((fn) => fn.name === name)?.body ?? arg.text;
  return arg.text;
}

function packageName(specifier) {
  if (!specifier || /^[./#]|^(?:node|https?):/.test(specifier)) return undefined;
  return specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

function imports(file) {
  if (!file.js) return [];
  const records = [];
  for (const [i, token] of file.tokens.entries()) {
    if (!["import", "from", "require", "export"].includes(token.value) || file.tokens[i - 1]?.value === ".") continue;
    const following = file.tokens[i + 1];
    const dynamic = following?.value === "(" && token.value === "import";
    const literal = following?.value === "(" ? file.tokens[i + 2] : following;
    const specifier = plain(literal?.value);
    if (specifier) records.push({ specifier, package: packageName(specifier), start: token.start, dynamic,
      typeOnly: token.value === "from" && /^\s*(?:import|export)\s+type\b/.test(file.code.slice(file.code.lastIndexOf("\n", token.start - 1) + 1, token.start)),
    });
  }
  return records;
}

function relativeImport(file, name) {
  if (file.importBindings?.has(name)) return file.importBindings.get(name);
  return { file, name };
}

function localImportPath(file, specifier, files) {
  const base = normalizePath(join(dirname(file.path), specifier));
  return [base, base.replace(/\.m?js$/, ".ts"), ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"].map((ext) => base + ext)]
    .find((candidate) => files.has(candidate));
}

function prepareImports(file, files) {
  file.importBindings = new Map();
  file.bindingSources = new Map();
  function register(specifier, defaultName, bindings, destructured = false) {
    const imported = specifier.startsWith(".") && files.get(localImportPath(file, specifier, files));
    function bind(name, local) {
      file.bindingSources.set(local, { specifier, name });
      if (imported) file.importBindings.set(local, { file: imported, name });
    }
    if (defaultName) bind("default", defaultName);
    for (const binding of (bindings ?? "").split(",")) {
      const [name, alias] = binding.trim().replace(/^type\s+/, "").split(destructured ? /\s*:\s*/ : /\s+as\s+/);
      if (name) bind(name, alias ?? name);
    }
  }
  for (const match of file.code.matchAll(/\bimport\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^{}]*)\}\s*)?from\s*["']([^"']+)["']/g)) {
    register(match[3], match[1], match[2]);
  }
  for (const match of file.code.matchAll(/\bimport\s+\*\s+as\s+([\w$]+)\s+from\s*["']([^"']+)["']/g)) register(match[2], match[1]);
  for (const match of file.code.matchAll(/\b(?:const|let)\s*\{([^{}]+)\}\s*=\s*await\s+import\(\s*["'](\.[^"']+)["']\s*\)/g)) {
    register(match[2], undefined, match[1], true);
  }
}

function functionTarget(file, name) {
  if (!identifier.test(name ?? "")) return undefined;
  const target = relativeImport(file, name);
  const fn = target.file.namedFunctions.get(target.name);
  return fn ? { file: target.file, fn } : undefined;
}

function callTarget(file, call) {
  if (call.path !== call.name || isConstructor(call, call.name)) return undefined;
  const local = file.namedFunctions.get(call.name);
  if (local && call.fn?.parameters.some((param) => parameterName(param) === call.name)) return undefined;
  return functionTarget(file, call.name);
}

function parameterName(param) {
  return param.trim().match(/^(\.\.\.)?([\w$]+)\s*(?:[?:=]|$)/)?.slice(1).filter(Boolean).join("");
}

function routerName(file, call) {
  const root = call.tokens[call.root];
  const previous = call.tokens[call.root - 1]?.value;
  if (previous !== "new" && root.value !== "Hono" && !call.previous) return root.value;
  if (call.previous) {
    let first = call;
    while (first.previous) first = first.previous;
    const firstToken = first.tokens[first.root];
    if (firstToken.value !== "Hono" && first.tokens[first.root + 1]?.value === ".") return firstToken.value;
  }
  const prefix = file.code.slice(Math.max(0, root.start - 200), root.start);
  return prefix.match(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:new\s+)?$/)?.[1]
    ?? call.fn?.name ?? `router@${root.start}`;
}

const routeMethods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all", "on", "use", "route"]);
const routerKey = (file, name) => `${file.path}#${name}`;
const joinRoute = (prefix, route) => `${prefix.replace(/\/$/, "")}/${route.replace(/^\//, "")}`.replace(/\/$/, "") || "/";
const routeShape = (path) => path.replace(/\$\{[^}]+\}|:[\w-]+|\{[\w-]+\}/g, ":").split(/[?#]/, 1)[0].replace(/\/$/, "") || "/";
function sameRoute(a, b) {
  const left = routeShape(a);
  const right = routeShape(b);
  if (left === right) return true;
  const pattern = left.split("/").map((part) => part === ":" ? "[^/]+" : quote(part)).join("/").replace(/\\\*/g, ".*");
  return new RegExp(`^${pattern}$`).test(right);
}

function routeInventory(files, config) {
  const groups = new Map();
  const mounts = [];
  const pages = [];
  const api = [];
  const registered = new Map();
  const reachedKeys = new Set();
  const routerSymbol = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:new\s+Hono\b|(?:workerRouter|createRouter)\s*\()/g;
  const auth = wordList(config.authGuards);
  for (const file of files.values()) {
    if (!file.test && !file.fixture && matches(file.path, config.clientPaths) && /\.html?$/.test(file.path)) {
      const page = file.path.split("/").slice(1).join("/").replace(/(?:^|\/)index\.html?$/, "").replace(/\.html?$/, "").replace(/\/$/, "");
      pages.push({ method: "PAGE", route: `/${page}`, ...item(file.path, 1) });
    }
    if (!file.js || file.test || file.fixture) continue;
    const symbols = new Set([...file.code.matchAll(routerSymbol)].map((match) => match[1]));
    const hasHono = /(?:["']hono["']|\bnew\s+Hono\b)/.test(file.code);
    for (const call of file.calls) {
      if (!routeMethods.has(call.name) || !call.args.length) continue;
      const on = call.name === "on";
      const use = call.name === "use";
      const path = plain(call.args[on ? 1 : 0]?.text) ?? (use ? "*" : "");
      if (path !== "*" && !path.startsWith("/")) continue;
      const engine = matches(file.path, config.tenantRoutePaths);
      const method = on ? plain(call.args[0].text)?.toUpperCase() : call.name.toUpperCase();
      if (!method) continue;
      const router = routerName(file, call);
      const conventional = /^(?:app|router|server|\w+(?:App|Router|Api))$/.test(router);
      if (!symbols.has(router) && !hasHono && !(conventional && (engine || apiPath.test(path)))) continue;
      if (!symbols.has(router) && !conventional && !call.previous && !hasHono) continue;
      const key = routerKey(file, router);
      if (!groups.has(key)) groups.set(key, []);
      const argOffset = on ? 2 : use && !plain(call.args[0]?.text) ? 0 : 1;
      const args = call.args.slice(argOffset);
      let body = args.map((arg) => handlerBody(file, arg)).join("\n");
      const imported = relativeImport(file, args.at(-1)?.text.trim());
      if (imported.file !== file) body += "\n" + (imported.file.functions?.find((fn) => fn.name === imported.name)?.body ?? "");
      const route = { file, call, key, router, method, path, body, args, engine };
      if (method === "USE") route.guarded = auth.test(body);
      if (method === "ROUTE" && args[0]) {
        const symbol = args[0].text.match(/^([\w$]+)/)?.[1];
        const child = relativeImport(file, symbol);
        route.child = routerKey(child.file, child.name);
        mounts.push(route);
      }
      groups.get(key).push(route);
    }
  }
  const mounted = new Set(mounts.map((route) => route.child));
  const visited = new Set();
  function visit(key, prefix, inherited, stack) {
    const identity = JSON.stringify([key, prefix, inherited]);
    if (stack.has(key) || visited.has(identity)) return;
    visited.add(identity);
    reachedKeys.add(key);
    const parents = new Set([...stack, key]);
    const middleware = [];
    for (const route of groups.get(key) ?? []) {
      const guarded = inherited || middleware.some((guard) => sameRoute(joinRoute(prefix, guard), joinRoute(prefix, route.path))
        || route.method === "ROUTE" && guard.replace(/\/\*$/, "") === route.path);
      if (route.method === "USE" || route.method === "ALL" && route.path.endsWith("*") && auth.test(route.body)) {
        if (route.guarded || auth.test(route.body)) middleware.push(route.path);
      }
      if (route.method === "ROUTE") visit(route.child, joinRoute(prefix, route.path), guarded, parents);
      if (["USE", "ROUTE"].includes(route.method)) continue;
      const full = joinRoute(prefix, route.path);
      const signatures = registered.get(route) ?? [];
      signatures.push({ route: full, guarded });
      registered.set(route, signatures);
      const fallback = route.method === "ALL" && full.endsWith("*") && /(?:^|\D)401(?:\D|$)/.test(route.body);
      if (!fallback) api.push({ method: route.method, route: full, ...item(route.file.path, route.file.line(route.call.at)) });
    }
  }
  for (const key of groups.keys()) {
    if (!mounted.has(key)) visit(key, "", false, new Set());
  }
  for (const key of groups.keys()) {
    if (!reachedKeys.has(key)) visit(key, "", false, new Set());
  }
  const routeRows = [...pages, ...api];
  const seen = new Set();
  return {
    routes: routeRows.filter((route) => {
      const key = JSON.stringify(route);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
    registrations: [...registered].map(([route, mountedAs]) => ({ ...route, mountedAs })),
  };
}

function maskSqlComments(text) {
  return text.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (part) => part.startsWith("'") ? part : part.replace(/[^\n]/g, " "));
}

function sqlStatements(text) {
  const statements = [];
  let start = 0;
  for (const token of text.matchAll(/'(?:''|[^'])*'|"(?:""|[^"])*"|\$([\w]*)\$[\s\S]*?\$\1\$|;/g)) {
    if (token[0] !== ";") continue;
    const statement = text.slice(start, token.index);
    if (statement.trim()) statements.push({ start, text: statement });
    start = token.index + 1;
  }
  if (text.slice(start).trim()) statements.push({ start, text: text.slice(start) });
  return statements;
}

function columnClauses(text) {
  const clauses = [];
  let depth = 0;
  let start = 0;
  for (const token of text.matchAll(/'(?:''|[^'])*'|"(?:""|[^"])*"|[(),]/g)) {
    if (token[0] === "(") depth++;
    if (token[0] === ")") depth--;
    if (token[0] !== "," || depth) continue;
    clauses.push({ start, text: text.slice(start, token.index) });
    start = token.index + 1;
  }
  clauses.push({ start, text: text.slice(start) });
  return clauses;
}

const tableIdentifier = `(?:["\\w]+\\.)?["\\w]+`;
const sqlStatementStart = new RegExp(`^\\s*(?:insert\\s+into\\s+${tableIdentifier}\\s*(?:\\(|values\\b|select\\b|default\\b)|update\\s+${tableIdentifier}\\s+(?:\\w+\\s+)?set\\b|delete\\s+from\\s+${tableIdentifier}|select\\b[\\s\\S]*?\\bfrom\\s+${tableIdentifier}|with\\s+${tableIdentifier}\\s+as\\s*\\()`, "i");

function sqlInterpolation(file, start, end) {
  const expression = file.source.slice(start, end).trim();
  const name = expression.match(/^sql\.(?:raw|table|ref)\(\s*([\s\S]+?)\s*\)$/)?.[1];
  const value = plain(name) ?? file.constStrings?.get(name);
  const length = end - start + 3;
  return value && /^[\w."]+$/.test(value) ? value.padEnd(length) : file.source.slice(start - 2, end + 1).replace(/[^\r\n]/g, " ");
}

function sqlSnippets(file) {
  if (file.path.endsWith(".sql")) return [{ start: 0, text: maskSqlComments(file.code) }];
  const queryArgs = new Set(file.calls.filter((call) => /^(?:query|execute|prepare|unsafe)$/.test(call.name) || call.path === "sql.raw")
    .map((call) => call.args[0]?.start));
  const snippets = [];
  for (const [i, token] of file.tokens.entries()) {
    if (!/^[`"']/.test(token.value) || !/^\s*\b(?:with|select|insert|update|delete|merge|truncate)\b/i.test(token.value.slice(1))) continue;
    const previous = file.tokens[i - 1]?.value;
    const genericSql = previous === ">" && file.tokens.slice(Math.max(0, i - 45), i).some((part) => part.value === "sql");
    const executed = previous === "sql" || genericSql || queryArgs.has(token.start);
    if (!executed && !sqlStatementStart.test(token.value.slice(1, -1))) continue;
    let cursor = token.start + 1;
    let text = "";
    for (const { start, end } of token.expressions ?? []) {
      text += file.source.slice(cursor, start - 2) + sqlInterpolation(file, start, end);
      cursor = end + 1;
    }
    text += file.source.slice(cursor, token.end - 1);
    snippets.push({
      start: token.start + 1, text: maskSqlComments(text), standalone: !executed,
      interpolations: token.expressions?.map((expression) => ({
        text: expression.text, prefix: file.source.slice(Math.max(token.start + 1, expression.start - 100), expression.start - 2),
      })),
    });
  }
  return snippets;
}

const tableName = (value) => value.replaceAll('"', "").replace(/^next\./i, "").toLowerCase();
function parseSchema(files, config) {
  const tables = new Map();
  const ddl = [];
  for (const file of files.values()) {
    if (!matches(file.path, config.schemaPaths)) continue;
    if (file.path.endsWith(".sql")) {
      const sql = maskSqlComments(file.code);
      ddl.push({ file, sql });
      for (const match of sql.matchAll(new RegExp(`\\bcreate\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(${tableIdentifier})\\s*\\(`, "gi"))) {
        const name = tableName(match[1]);
        const opening = match.index + match[0].length - 1;
        const columns = new Map();
        let depth = 1;
        let start = opening + 1;
        for (const part of sql.slice(start).matchAll(/'(?:''|[^'])*'|"(?:""|[^"])*"|[(),]/g)) {
          const offset = opening + 1 + part.index;
          if (part[0] === "(") depth++;
          if (part[0] === ")") depth--;
          if ((depth === 1 && part[0] === ",") || depth === 0) {
            const column = sql.slice(start, offset).match(/^\s*"?([\w]+)"?\s+(\w+)/);
            if (column && !/^(?:constraint|primary|foreign|check|unique|exclude|like)$/i.test(column[1])) {
              columns.set(column[1].toLowerCase(), {
                file, at: start + column[0].indexOf(column[1]), declaration: sql.slice(start, offset),
              });
            }
            start = offset + 1;
          }
          if (depth === 0) break;
        }
        tables.set(name, { name, columns, file, at: match.index, sql: true, readers: new Set() });
      }
    }
  }
  for (const file of files.values()) {
    if (!declarationPath.test(file.path) || !matches(file.path, config.schemaPaths)) continue;
    const interfaces = new Map();
    for (const match of file.code.matchAll(/\binterface\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) interfaces.set(match[1], match);
    for (const db of ["DB", "NextDatabase", "Database"]) {
      const mapping = interfaces.get(db);
      if (!mapping) continue;
      for (const match of mapping[2].matchAll(/^\s*["']?([\w.]+)["']?\??:\s*(\w+)\s*;/gm)) {
        const name = tableName(match[1]);
        if (tables.has(name) || name.startsWith("public.")) continue;
        const definition = interfaces.get(match[2]);
        const columns = new Map();
        if (definition) {
          const offset = definition.index + definition[0].indexOf("{") + 1;
          for (const column of definition[2].matchAll(/^\s*["']?(\w+)["']?\??:\s*[^;]+;/gm)) {
            columns.set(column[1], { file, at: offset + column.index + column[0].indexOf(column[1]), declaration: column[0] });
          }
        }
        tables.set(name, { name, columns, file, at: mapping.index + mapping[0].indexOf("{") + 1 + match.index, sql: false, readers: new Set() });
      }
    }
  }
  const indexes = new Map();
  for (const table of tables.values()) {
    indexes.set(table.name, new Set([...table.columns].filter(([, { declaration }]) => /\b(?:primary\s+key|unique|references)\b/i.test(declaration ?? "")).map(([name]) => name)));
  }
  for (const { sql } of ddl) {
    const indexPattern = new RegExp(`\\b(?:create\\s+(?:unique\\s+)?index[^;]+?\\bon|alter\\s+table(?:\\s+only)?)\\s+(${tableIdentifier})\\s*(?:using\\s+\\w+\\s*|add\\s+(?:constraint\\s+["\\w]+\\s+)?(?:primary\\s+key|unique)\\s*)?\\(\\s*"?([\\w]+)"?`, "gi");
    for (const match of sql.matchAll(indexPattern)) indexes.get(tableName(match[1]))?.add(match[2].toLowerCase());
  }
  return { tables, ddl, indexes };
}

const tableReads = /^(?:selectFrom|insertInto|updateTable|deleteFrom|mergeInto|innerJoin|leftJoin|rightJoin|fullJoin)$/;
const sqlTable = new RegExp(`\\b(?:from|join|insert\\s+into|update|delete\\s+from|merge\\s+into|references|truncate(?:\\s+table)?)\\s+(${tableIdentifier})(?:\\s+(?:as\\s+)?(?!where\\b|set\\b|on\\b|join\\b|group\\b|order\\b|returning\\b|limit\\b|values\\b|select\\b|inner\\b|left\\b|right\\b)([\\w"]+))?`, "gi");
const maskSqlStrings = (text) => text.replace(/'(?:''|[^'])*'/g, (literal) => literal.replace(/[^\r\n]/g, " "));

function tableArguments(file, call) {
  const text = call.args[0]?.text.trim();
  const direct = plain(text) ?? file.constStrings.get(text);
  return direct ? [direct] : text?.startsWith("[") ? [...text.matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]) : [];
}

function sqlRelations(text) {
  return [...maskSqlStrings(text).matchAll(sqlTable)].map((match) => ({
    table: tableName(match[1]), alias: (match[2] ?? "").replaceAll('"', "").toLowerCase(), at: match.index,
  }));
}

function schemaUsage(context) {
  const { tables } = context.schema;
  const references = new Map();
  const columns = new Map();
  function record(name, file, offset, sql = false) {
    const table = tables.get(name);
    if (!table) return;
    table.readers.add(file.path);
    if (!references.has(name)) references.set(name, []);
    references.get(name).push({ path: file.path, line: file.line(offset), sql });
  }
  function useColumn(name, column) {
    if (column !== "*" && !tables.get(name)?.columns.has(column)) return;
    if (!columns.has(name)) columns.set(name, new Set());
    columns.get(name).add(column);
  }
  function referenceColumns(relations, values) {
    for (const value of values) {
      const names = value.toLowerCase().replaceAll('"', "").replace(/\s+as\s+[\w$]+$/, "").split(".");
      const column = names.pop();
      const receiver = names.pop();
      const targets = relations.filter(({ table, alias }) => receiver ? receiver === alias || receiver === table.split(".").at(-1) : tables.get(table)?.columns.has(column));
      if (new Set(targets.map(({ table }) => table)).size === 1) useColumn(targets[0].table, column);
    }
  }
  function sqlUsage(file, text, start, database) {
    const relations = sqlRelations(text);
    for (const { table, at } of relations) record(table, file, start + at, database);
    if (!relations.length) return;
    const masked = maskSqlStrings(text);
    const words = [...masked.matchAll(/(?:["\w]+\.)*(?:\b[A-Za-z_]\w*\b|\*)/g)].map((match) => match[0]);
    referenceColumns(relations, words.filter((value) => value !== "*"));
    for (const star of masked.matchAll(/\bselect\s+(?:distinct\s+)?\*/gi)) {
      const from = relations.find((entry) => entry.at > star.index);
      if (from) useColumn(from.table, "*");
    }
    const insert = masked.match(new RegExp(`\\binsert\\s+into\\s+(${tableIdentifier})\\s*\\(([^)]+)\\)`, "i"));
    if (insert) for (const col of insert[2].split(",")) useColumn(tableName(insert[1]), col.trim().replaceAll('"', "").toLowerCase());
  }
  for (const file of context.production) {
    if (!matches(file.path, context.config.schemaConsumers)) continue;
    for (const call of file.calls) {
      if (!tableReads.test(call.name) || call.previous && tableReads.test(call.previous.name)) continue;
      const steps = chain(call);
      if (steps.find((step) => tableReads.test(step.name)) !== call) continue;
      const relations = steps.filter((step) => tableReads.test(step.name)).flatMap((step) => tableArguments(file, step))
        .map((value) => {
          const [name, alias] = value.toLowerCase().split(/\s+(?:as\s+)?/);
          const table = tableName(name);
          record(table, file, call.at);
          return { table, alias };
        });
      const target = relations[0]?.table;
      if (!target) continue;
      for (const step of steps) {
        if (step.name === "selectAll") {
          const receiver = plain(step.args[0]?.text);
          for (const entry of relations) if (!receiver || entry.alias === receiver || entry.table === receiver) useColumn(entry.table, "*");
        }
        const args = /^(?:where|whereRef|orderBy|groupBy|select|returning|innerJoin|leftJoin|rightJoin|fullJoin|column|columns)$/.test(step.name)
          ? step.args.slice(step.name.endsWith("Join") ? 1 : 0, /^(?:where|orderBy)$/.test(step.name) ? 1 : undefined) : [];
        referenceColumns(relations, args.flatMap((arg) => [...arg.text.matchAll(/["']([\w.]+)["']/g)].map((match) => match[1])));
        if (/^(?:values|set|doUpdateSet)$/.test(step.name)) {
          for (const arg of step.args) for (const match of arg.text.matchAll(/(?:[{,]\s*)["']?(\w+)["']?\s*(?=[:,}])/g)) useColumn(target, match[1]);
        }
      }
    }
    for (const snippet of file.sql) sqlUsage(file, snippet.text, snippet.start, false);
  }
  for (const file of context.files.values()) {
    if (!file.path.endsWith(".sql") || file.fixture || file.test) continue;
    const sql = maskSqlComments(file.code);
    for (const { start, text } of sqlStatements(sql)) {
      if (!/^\s*(?:create\s+table|alter\s+table|create\s+(?:unique\s+)?index|create\s+(?:constraint\s+)?trigger|drop\s+)\b/i.test(text)) sqlUsage(file, text, start, true);
      if (/^\s*create\s+(?:constraint\s+)?trigger\b/i.test(text)) {
        const trigger = text.match(new RegExp(`\\bon\\s+(${tableIdentifier})`, "i"));
        if (trigger) {
          const name = tableName(trigger[1]);
          record(name, file, start + trigger.index, true);
          for (const col of text.slice(0, trigger.index).match(/\bupdate\s+of\s+(.+)$/is)?.[1].split(",") ?? []) useColumn(name, col.trim().toLowerCase());
        }
      }
      for (const match of text.matchAll(new RegExp(`\\breferences\\s+(${tableIdentifier})\\s*\\(([^)]+)\\)`, "gi"))) {
        record(tableName(match[1]), file, start + match.index, true);
        for (const col of match[2].split(",")) useColumn(tableName(match[1]), col.trim().replaceAll('"', "").toLowerCase());
      }
    }
  }
  for (const [table, indexes] of context.schema.indexes) for (const column of indexes) useColumn(table, column);
  return { references, columns };
}

function modelInventory(files) {
  const models = [...files.values()].filter((file) => file.path.endsWith(".tla")).map((file) => ({
    ...item(file.path, 1),
    module: file.code.match(/----\s+MODULE\s+(\w+)/)?.[1] ?? basename(file.path, ".tla"),
    linked_from: [],
  }));
  for (const file of files.values()) {
    if (!file.js && !file.path.endsWith(".md")) continue;
    const modelNames = new Set([...file.source.matchAll(/([\w.-]+)\.tla\b/g)].map((match) => match[1]));
    if (!modelNames.size) continue;
    for (const model of models) {
      if (modelNames.has(basename(model.path, ".tla"))) model.linked_from.push(file.path);
    }
  }
  return models;
}

function workspace(path) {
  const parts = path.split("/");
  if (parts.length === 1) return ".";
  return /^(?:packages|apps|services)$/.test(parts[0]) && parts.length > 2 ? parts.slice(0, 2).join("/") : parts[0];
}

function readFeatureMap(context, option) {
  const path = option ? resolve(option) : [...context.files.keys()].find((entry) => matches(entry, context.config.featureMapPaths));
  if (!path) return { path: null, features: [] };
  const data = option ? readJson(path) : readJson(resolve(context.root, path));
  const features = Array.isArray(data) ? data : data.features;
  if (!Array.isArray(features)) throw new Error("Feature Map requires a features array.");
  const ids = new Set();
  for (const feature of features) {
    if (!isObject(feature) || typeof feature.id !== "string" || !feature.id || ids.has(feature.id)) throw new Error("Feature Map requires unique, nonempty feature IDs.");
    ids.add(feature.id);
    for (const field of ["routes", "tables", "tests"]) {
      if (feature[field] !== undefined && (!Array.isArray(feature[field]) || feature[field].some((entry) => typeof entry !== "string"))) {
        throw new Error(`Feature Map feature ${feature.id} requires a string array for ${field}.`);
      }
    }
  }
  return { path: option ? relative(context.root, path) : path, features };
}

function p01(context, add, thresholds) {
  for (const file of context.production) {
    for (const fn of file.functions) {
      if (fn.maxDepth <= thresholds.maxDepth && fn.complexity <= thresholds.maxComplexity) continue;
      add(file, fn.start, "complex_function", `Function depth ${fn.maxDepth}, cognitive complexity ${fn.complexity}.`, fn.name || fn.params);
    }
  }
}

function p02(context, add, thresholds) {
  for (const file of context.production) {
    const isBarrel = matches(file.path, context.config.barrelPaths) && (file.pureBarrel
      ?? (/\bexport\b/.test(file.code) && !/\bexport\s+(?:const|function|class|default|let|var)\b/.test(file.code)));
    if (isBarrel) continue;
    const exported = [];
    const reExports = [...file.code.matchAll(/^\s*export\s+(?:\*|\{[^}]+\})\s+from\b/gm)];
    const exportedNames = file.exportedNames ?? new Set(
      [...file.code.matchAll(/\bexport\s+(?:default\s+)?(?:(?:async\s+)?function|const|let|var)\s+([\w$]+)/g)].map((match) => match[1]),
    );
    for (const fn of file.functions) {
      if (!exportedNames.has(fn.name)) continue;
      const expression = returnExpression(fn)?.trim().replace(/^await\s+/, "");
      const call = expression && scopedCalls(file, fn).find((entry) =>
        entry.path === entry.name && !entry.previous && atCall(file, entry) === expression);
      const params = fn.parameters.map(parameterName);
      const pure = call && (file.bindingSources.has(call.name) || callTarget(file, call))
        && call.name !== fn.name && !params.includes(call.name)
        && !fn.parameters.some((param) => /(?:^|[^=])=(?!=|>)/.test(param))
        && call.args.length === params.length && params.every((name, index) => name && name === call.args[index].text.trim());
      exported.push({ fn, pure });
    }
    exported.sort((a, b) => a.fn.start - b.fn.start);
    const wrappers = exported.filter((entry) => entry.pure);
    const soleWrapper = wrappers.length === 1 && exported.length === 1 && file.functions.length === 1;
    if (wrappers.length >= thresholds.minWrapperExports || soleWrapper) {
      add(file, wrappers[0]?.fn.start ?? 0, "wrapper_sprawl", `${wrappers.length} exported functions forward their arguments unchanged.`, wrappers.map(({ fn }) => fn.name).join(","));
    }
    if (exported.length + reExports.length >= thresholds.minExportsForRatio
      && (wrappers.length + reExports.length) / (exported.length + reExports.length) > thresholds.maxExportRatio) {
      add(file, exported[0]?.fn.start ?? reExports[0]?.index ?? 0, "export_ratio", "Forwarders and re-exports dominate the module's callable exports.", "exports");
    }
  }
}

function numericValue(expression, scope) {
  let value = expression?.trim();
  if (identifier.test(value ?? "")) {
    value = scope.match(new RegExp(`\\bconst\\s+${quote(value)}\\s*=\\s*(\\d+)\\b`))?.[1];
  }
  return /^\d+$/.test(value ?? "") ? Number(value) : undefined;
}

function retryLoop(file, loop, fn) {
  const header = file.code.slice(loop.start, loop.bodyStart);
  const counted = header.match(/\bfor\s*\(\s*(?:let|var)\s+(\w+)\s*=\s*(\d+)\s*;\s*\1\s*(<|<=)\s*([\w$]+)\s*;\s*(?:\1\s*\+\+|\+\+\s*\1)\s*\)/);
  if (counted) {
    const upper = numericValue(counted[4], fn?.body ?? file.code);
    return { counter: counted[1], cap: upper === undefined ? undefined : upper - Number(counted[2]) + Number(counted[3] === "<=") };
  }
  const decreasing = header.match(/\bwhile\s*\(\s*(\w+)\s*--\s*(?:>\s*0)?\s*\)/);
  if (decreasing) {
    const n = (fn?.body ?? file.code).match(new RegExp(`\\b(?:let|var)\\s+${quote(decreasing[1])}\\s*=\\s*([\\w$]+)`))?.[1];
    return { counter: decreasing[1], cap: numericValue(n, fn?.body ?? file.code) };
  }
  return { cap: undefined };
}

function isDelay(file, call) {
  const binding = file.bindingSources.get(call.name);
  return /^(?:sleep|delay|pause|wait|setTimeout|backoff)$/i.test(call.name)
    || /^(?:sleep|delay|setTimeout)$/.test(binding?.name ?? "");
}

function delayArgument(call) {
  return call.args[call.name === "setTimeout" && call.args.length > 1 ? 1 : 0]?.text ?? "";
}

function retryWaitProblems(file, calls, fn, counter) {
  const waits = calls.filter((call) => isDelay(file, call));
  const expressions = waits.map((call) => {
    const arg = delayArgument(call).trim();
    if (!identifier.test(arg)) return arg;
    const before = file.code.slice(fn?.bodyStart ?? 0, call.start);
    return [...before.matchAll(new RegExp(`\\b(?:const|let)\\s+${quote(arg)}\\s*=\\s*([^;\\n]+)`, "g"))].at(-1)?.[1] ?? arg;
  });
  const jitter = /\b(?:Math\.random|randomInt|crypto\.getRandomValues|(?:with|add)[\w$]*Jitter)\s*\(/i;
  return [
    (!expressions.length || expressions.some((arg) => !counter || !wordList([counter]).test(arg)) && !expressions.every((arg) => /\b(?:backoff|exponentialDelay)\s*\(/i.test(arg))) && "fixed or missing delay",
    (!expressions.length || !expressions.every((arg) => jitter.test(arg))) && "no jitter",
  ].filter(Boolean);
}

function p03(context, add, { serializationRetryCap }) {
  for (const file of context.production) {
    for (const loop of file.loops) {
      const header = file.code.slice(loop.start, loop.bodyStart);
      if (!/^(?:for\s*\([^;]+;|for\s*\(\s*;|while\b|do\b)/.test(header) || /\b(?:const|let|var)\s+\w+\s+(?:of|in)\b/.test(header)) continue;
      const inLoop = scopedCalls(file, loop);
      const catches = file.catches.filter((entry) => nestedIn(loop, entry));
      const failure = catches.find((entry) => {
        const tryBody = file.code.slice(entry.tryStart, entry.tryEnd);
        const catchBody = file.code.slice(entry.bodyStart, entry.end);
        return !/^\s*\{\s*(?:throw|return)\b/.test(catchBody)
          && /\b(?:return|break|continue|await)\b/.test(tryBody) && inLoop.some((call) => call.start >= entry.tryStart && call.end <= entry.tryEnd && !isDelay(file, call));
      });
      const body = file.code.slice(loop.bodyStart, loop.end);
      const pollsStatus = /\b(?:deadline|expiresAt)\b/.test(body) && /\b(?:status|completed|pending|ready)\b/.test(body)
        && !inLoop.some((call) => /^(?:send|publish|insertInto|updateTable|dispatch)$/.test(call.name) || writeMethod.test(methodOptions(call) ?? ""));
      if (pollsStatus) continue;
      const responseRetry = !failure && /\b(?:return|break)\b/.test(body) && /(?:!\s*\w+\.ok\b|\b(?:retryable|isTemporary)\s*\(|\bstatus\s*(?:===|>=)\s*(?:429|5\d\d)\b)/.test(body);
      if (!failure && !responseRetry) continue;
      const fn = failure?.fn ?? inLoop[0]?.fn;
      const { cap, counter } = retryLoop(file, loop, fn);
      if (cap !== undefined && cap <= Math.max(2, serializationRetryCap)) continue;
      const failureCalls = failure ? inLoop.filter((call) => nestedIn(failure, call)) : inLoop;
      const cutoff = /(?:\b(?:deadline|expiresAt)\b[^;\n]{0,60}\b(?:break|throw|return)\b|\bif\s*\(\s*[\w.]+\.aborted\s*\)\s*(?:break|throw|return))/;
      const issues = [cap === undefined && !cutoff.test(body) && "no visible bound", ...retryWaitProblems(file, failureCalls, fn, counter)].filter(Boolean);
      if (issues.length) add(file, loop.start, "retry_policy", `Retry has ${issues.join(", ")}.`, fn?.name ?? normalize(header));
    }
    for (const failure of file.catches) {
      const calls = scopedCalls(file, failure);
      const fn = failure.fn;
      const attempt = calls.find((call) => call.path === fn?.name);
      const earlier = file.calls.filter((call) => call.start >= failure.tryStart && call.end <= failure.tryEnd);
      const reattempt = calls.find((call) => earlier.some((first) => first.path === call.path));
      const scheduled = reattempt && calls.some((call) => call.name === "setTimeout" && nestedIn(call, reattempt));
      if (!attempt && !scheduled) continue;
      const guard = file.code.slice(failure.bodyStart, (attempt ?? reattempt).start);
      const counter = fn?.parameters.map(parameterName).find((name) => name && attempt?.args.some((arg) =>
        new RegExp(`^\\s*${quote(name)}\\s*[+-]\\s*1\\s*$`).test(arg.text)));
      const bounded = counter && new RegExp(`\\bif\\s*\\([^)]*\\b${quote(counter)}\\s*(?:[<>]=?|===)\\s*\\d+[^)]*\\)\\s*\\{?\\s*(?:throw|return)\\b`).test(guard);
      const issues = [!bounded && "no visible bound", ...retryWaitProblems(file, calls, fn, counter)].filter(Boolean);
      if (issues.length) add(file, (attempt ?? reattempt).at, "retry_policy", `Retry has ${issues.join(", ")}.`, fn?.name ?? "");
    }
  }
}

function methodOptions(call) {
  return call.args[1]?.text.match(/\bmethod\s*:\s*["'](\w+)["']/i)?.[1].toUpperCase();
}
function fetchCall(call) {
  if (/^(?:fetch|globalThis\.fetch|window\.fetch)$/.test(call.path)) return true;
  return call.path === call.name && call.fn?.parameters.some((param) => parameterName(param) === call.name
    && /(?::\s*typeof\s+(?:globalThis\.)?fetch\b|=\s*(?:globalThis\.)?fetch\s*$)/.test(param));
}

function sendEffect(call, config) {
  const receiver = call.path.split(".").at(-2);
  return /^(?:sendEmail|sendWebhook|postWebhook)$/.test(call.name) || call.name === "send"
    && [...config.sendReceivers, "emails"].some((name) => name.toLowerCase() === receiver?.toLowerCase());
}

function guardCall(call, config) {
  return config.saveGuards.includes(call.name) && !/^(?:idempotency_?key|save_receipt|tool_call)$/i.test(call.name);
}

function claimGuard(text) {
  for (const claim of text.matchAll(/\b(?:const|let)\s+(\w+)\s*=/g)) {
    const rest = text.slice(claim.index + claim[0].length);
    const body = rest.match(/^\s*(?:await\s+)?[\s\S]{0,1200}?(?:\bonConflict\s*\(|\bon\s+conflict\b|\bfor\s+update\s+skip\s+locked\b)[\s\S]{0,1200}?(?:\breturning\b|executeTakeFirst)/i);
    if (!body) continue;
    const after = rest.slice(body[0].length);
    if (new RegExp(`\\bif\\s*\\(\\s*(?:!\\s*${quote(claim[1])}\\b|${quote(claim[1])}(?:\\.rows)?\\.length\\s*===?\\s*0)\\s*\\)\\s*\\{?\\s*(?:return|throw)\\b`).test(after)) {
      return true;
    }
  }
  return false;
}

function routeHasUnsafeEffect(route, config) {
  function visit(file, range, seen = new Set()) {
    if (seen.has(range)) return false;
    const active = new Set([...seen, range]);
    const calls = scopedCalls(file, range);
    const guardCallbacks = calls.filter((call) => guardCall(call, config)).flatMap((call) => call.args.filter(({ text }) => /=>|\bfunction\b/.test(text)));
    for (const call of calls) {
      if (guardCall(call, config) || guardCallbacks.some((arg) => nestedIn(arg, call))) continue;
      const before = file.code.slice(range.start, call.start);
      const unresolvedEffect = call.path === call.name && /^(?:createPayment|publish[A-Z]\w*|write[A-Z]\w*|dispatch\w*|sendInvite|chargeCard)$/.test(call.name) && !callTarget(file, call);
      if (sendEffect(call, config) || unresolvedEffect) {
        if (!claimGuard(before) && !/\bidempotency[-_]?key["']?\s*:/i.test(atCall(file, call))) return true;
      }
      const target = callTarget(file, call);
      if (target && visit(target.file, target.fn, active)) return true;
    }
    return file.queries.some((query) => query.write && nestedIn(range, query) && !guardCallbacks.some((arg) => nestedIn(arg, query))
      && !/\bon\s+conflict\b|\bonConflict\s*\(/i.test(query.text) && !claimGuard(file.code.slice(range.start, query.start))
      && !/\b(?:where|and)\s*(?:\(\s*["'])?(?:[\w.]+\.)?(?:state|status|claim_id|idempotency_key)\b/i.test(query.text)
      && (/\b(?:insert\s+into|insertInto|mergeInto)\b/i.test(query.text) || /\b(?:push|append|increment|randomUUID|gen_random_uuid)\b/i.test(query.text)));
  }
  const handler = route.args.at(-1);
  if (!handler) return false;
  const target = functionTarget(route.file, handler.text.trim());
  return target ? visit(target.file, target.fn) : visit(route.file, handler);
}

function p04(context, add) {
  const { config, registrations } = context;
  const writes = registrations.filter((route) => writeMethod.test(route.method));
  const unsafe = new Set(writes.filter((route) => routeHasUnsafeEffect(route, config)));
  for (const route of unsafe) {
    add(route.file, route.call.at, "mutation_without_key", `${route.method} ${route.mountedAs[0].route} has an effect with no visible replay guard.`, `${route.method} ${route.path}`);
  }
  for (const file of context.production) {
    for (const call of file.calls) {
      if (!fetchCall(call)) continue;
      const method = methodOptions(call);
      if (!writeMethod.test(method ?? "")) continue;
      const target = routeArgument(call.args[0]);
      if (!target || !mutationName.test(`${target} ${call.fn?.name ?? ""}`) || /\bidempotency[-_]?key["']?\s*:/i.test(atCall(file, call))) continue;
      const servers = writes.filter((route) => route.method === method && route.mountedAs.some(({ route: path }) => sameRoute(path, target)));
      if (!servers.length || servers.some((route) => unsafe.has(route))) {
        add(file, call.at, "client_mutation_without_key", `${method} fetch has no visible idempotency key or guarded server route.`, `${method} ${target}`);
      }
    }
  }
}

function p05(context, add) {
  for (const file of context.production) {
    if (!matches(file.path, context.config.domainPaths) || matches(file.path, context.config.domainExcludePaths)) continue;
    for (const call of file.calls) {
      if (call.fn && call.end <= call.fn.paramsEnd) continue;
      const sdk = isConstructor(call, call.name) && /^(?:Anthropic|OpenAI|S3Client|Stripe|Resend|Postmark|Client|Pool|Kysely|Twilio|GoogleGenAI)$/.test(call.name);
      const clock = call.path === "Date.now" || isConstructor(call, "Date") && !call.args.length;
      const [receiver] = call.path.split(".");
      const filesystem = /^(?:node:)?fs(?:\/promises)?$/.test(file.bindingSources.get(receiver)?.specifier ?? "")
        || receiver === "fs" && call.path.startsWith("fs.");
      const ambientFetch = /^(?:fetch|globalThis\.fetch|window\.fetch)$/.test(call.path)
        && !call.fn?.parameters.some((param) => parameterName(param) === "fetch" || /^\{[^}]*\bfetch\b/.test(param));
      if (!ambientFetch && !clock && !filesystem && !sdk) continue;
      add(file, call.at, "hardwired_domain_dependency", `${sdk ? "SDK construction" : call.path} is hardwired into a domain module.`, `${call.fn?.name ?? ""}:${call.path}`);
    }
  }
}

function routeArgument(arg) {
  const text = arg?.text.trim() ?? "";
  const template = text.startsWith("\x60") && readTemplate(text, 0);
  const path = plain(text) ?? (template?.end === text.length ? text.slice(1, -1) : undefined);
  return path?.startsWith("/") ? path : undefined;
}

function p06(context, add, { minPackages }) {
  const groups = new Map();
  function record(kind, signature, file, start, label) {
    const key = `${kind}:${signature}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ file, start, label });
  }
  for (const route of context.routes) {
    if (["ALL", "PAGE"].includes(route.method) || route.route.endsWith("*")) continue;
    const file = context.files.get(route.path);
    record("route", `${route.method} ${routeShape(route.route)}`, file, file.lineStarts[route.line - 1], `${route.method} ${route.route}`);
  }
  for (const file of context.production) {
    for (const match of file.code.matchAll(/\b(?:export\s+)(?:interface|type)\s+([\w$]+)\s*(?:=\s*)?\{([^{}]+)\}/g)) {
      const fields = [...match[2].matchAll(/(?:^|[;,\n])\s*(?:readonly\s+)?([\w$]+)(\??)\s*:\s*([^;\n]+)/g)]
        .map((part) => `${part[1]}${part[2]}:${part[3].replace(/\s/g, "").replace(/,$/, "")}`).sort();
      if (fields.length >= 2) record("shape", `${match[1]}:${fields.join(",")}`, file, match.index, match[1]);
    }
    const enumPattern = /\b(?:export\s+type\s+([\w$]+)\s*=\s*((?:\|?\s*["'][\w -]+["']\s*){2,})|(?:const|enum)\s+([\w$]*(?:status(?:es)?|stages?|phases?|fees?|thresholds?|commissions?)[\w$]*)\s*(?:=\s*|(?=\{))(\[[^\]]+\]|\{[^}]+\}|\d+(?:\.\d+)?\b))/gi;
    for (const match of file.code.matchAll(enumPattern)) {
      const name = match[1] ?? match[3];
      const declaration = match[2] ?? match[4];
      const values = [...declaration.matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]).sort();
      if (values.length >= 2) {
        const signature = match[1] ? values.join(",") : `${name.toLowerCase()}:${values.join(",")}`;
        record("enum", signature, file, match.index, name);
      } else if (/^\d/.test(declaration)) record("constant", `${name.toLowerCase()}=${declaration}`, file, match.index, name);
    }
  }
  for (const [key, entries] of groups) {
    const packages = new Set(entries.map(({ file }) => workspace(file.path)));
    if (packages.size < minPackages) continue;
    const unique = [...new Map(entries.map((entry) => [entry.file.path, entry])).values()];
    const first = unique[0];
    const kind = key.split(":", 1)[0];
    add(first.file, first.start, "duplicated_contract", `${kind} contract ${first.label} is repeated in ${packages.size} packages.`, key,
      unique.slice(1).map(({ file, start }) => item(file.path, file.line(start))));
  }
}

function p07(context, add, { minNameLength }) {
  for (const table of context.schema.tables.values()) {
    if (table.name.length < minNameLength) continue;
    const references = context.usage.references.get(table.name);
    if (!references?.length) {
      add(table.file, table.at, "unreferenced_table", `No source references canonical table ${table.name}.`, table.name);
      continue;
    }
    const columns = context.usage.columns.get(table.name);
    if (!references.some((reference) => !reference.sql) || columns?.has("*")) continue;
    for (const [name, location] of table.columns) {
      if (name.length < minNameLength || columns?.has(name)) continue;
      add(location.file, location.at, "unreferenced_column", `No source references ${table.name}.${name}.`, `${table.name}.${name}`);
    }
  }
}

function assertionBodies(file) {
  return file.calls.flatMap((call) => {
    const isTest = /^(?:it|test|specify)(?:\.(?:only|skip|todo|concurrent|serial))*$/.test(call.path);
    const callback = isTest && call.args.find((arg) => /=>|\bfunction\b/.test(arg.text) && !plain(arg.text));
    if (!callback || /\.(?:skip|todo)\b/.test(call.path)) return [];
    return [{ call, body: callback.text, start: callback.start, title: plain(call.args[0]?.text) ?? "test" }];
  });
}

const assertion = /\b(?:expect(?:TypeOf)?|assert(?:\.[\w$]+)?|should\.[\w$]+|(?:assert|verify|expect|check)[A-Z][\w$]*|rejects|throws|runCli)\s*\(|\.(?:toEqual|toBe|toHave|toMatch|toContain|toThrow)\w*\s*\(/;
function reachesAssertion(file, body, seen = new Set()) {
  if (assertion.test(body) || /\b(?:t|st)\.(?:ok|is|same|pass|truthy|falsy)\s*\(/.test(body)) return true;
  for (const match of body.matchAll(/\b([\w$]+)\s*\(/g)) {
    const target = relativeImport(file, match[1]);
    const helper = target.file.functions?.find((fn) => fn.name === target.name);
    if (!helper || seen.has(helper) || seen.size >= 12) continue;
    seen.add(helper);
    if (reachesAssertion(target.file, helper.body, seen)) return true;
  }
  return false;
}

function initializer(text, name) {
  const declaration = new RegExp(`\\b(?:const|let)\\s+${quote(name)}\\s*(?::[^=;\\n]+)?=\\s*`, "g");
  const match = [...text.matchAll(declaration)].at(-1);
  if (!match) return "";
  const rhs = text.slice(match.index + match[0].length);
  const { tokens } = tokenize(rhs);
  let end = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if ([";", "}", ","].includes(token.value) || i > 0 && /\n/.test(rhs.slice(end, token.start)) && /^(?:const|let|return|if|await)$/.test(token.value)) break;
    if (token.pair > i) i = token.pair;
    end = tokens[i].end;
  }
  return rhs.slice(0, end).trim();
}

function assertionOperands(file, start, body) {
  const calls = file.calls.filter((call) => start <= call.start && call.end <= start + body.length);
  return calls.flatMap((call) => {
    if (/^assert\.(?:strictEqual|equal|deepEqual|deepStrictEqual)$/.test(call.path) && call.args.length >= 2) return [call.args.slice(0, 2)];
    if (/^(?:toBe|toEqual|toStrictEqual)$/.test(call.name) && call.previous?.path === "expect" && call.previous.args[0] && call.args[0]) {
      return [[call.previous.args[0], call.args[0]]];
    }
    return [];
  });
}

function classValues(text, code, depth = 0) {
  if (!text || depth >= 6) return [];
  const expr = text.trim();
  const literal = plain(expr);
  if (literal !== undefined) return [literal];
  if (identifier.test(expr)) return classValues(initializer(code, expr), code, depth + 1);
  const { tokens } = tokenize(expr);
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].pair > i) i = tokens[i].pair;
    else parts.push(tokens[i]);
  }
  const calculate = (part) => classValues(part, code, depth + 1);
  const condition = parts.findIndex((token) => token.value === "?");
  const alternate = parts.findIndex((token, i) => i > condition && token.value === ":");
  if (condition >= 0 && alternate > condition) return [...calculate(expr.slice(parts[condition].end, parts[alternate].start)), ...calculate(expr.slice(parts[alternate].end))];
  const logical = parts.find(({ value }) => value === "&&" || value === "||" || value === "??");
  if (logical) return [
    ...(logical.value === "&&" ? [] : calculate(expr.slice(0, logical.start))),
    ...calculate(expr.slice(logical.end)),
  ];
  if (/^(?:clsx|cn|classNames)$/.test(tokens[0]?.value ?? "") && tokens[1]?.pair === tokens.length - 1) {
    return argumentRanges(tokens, 1, tokens[1].pair).flatMap(({ start, end }) => {
      const arg = expr.slice(start, end);
      return arg.startsWith("{") ? objectFields(arg).map(({ name }) => name) : calculate(arg);
    });
  }
  const plus = parts.find((token) => token.value === "+");
  if (plus) return combineClassParts([calculate(expr.slice(0, plus.start)), calculate(expr.slice(plus.end))], "");
  if (tokens[0]?.value === "[" && tokens[tokens[0].pair + 2]?.value === "join") {
    const join = tokens[0].pair + 3;
    return combineClassParts(argumentRanges(tokens, 0, tokens[0].pair).map(({ start, end }) => calculate(expr.slice(start, end))), plain(tokens[join + 1]?.value) ?? ",");
  }
  if (tokens[0]?.end === expr.length && tokens[0].expressions) {
    const variants = [];
    let cursor = 1;
    for (const { start, end } of tokens[0].expressions) {
      variants.push([expr.slice(cursor, start - 2)], calculate(expr.slice(start, end)));
      cursor = end + 1;
    }
    return combineClassParts([...variants, [expr.slice(cursor, -1)]], "");
  }
  return [];
}

function combineClassParts(parts, separator) {
  return parts.reduce((all, part, index) => all.flatMap((left) => (part.length ? part : ["*"]).map((right) =>
    left + (index ? separator : "") + right)).slice(0, 64), [""]);
}

function domSelectorProps(file, call) {
  const { path, args } = call;
  if (file.path === "app/js/call-mode.js" && path === "paragraph") return args[1];
  if (file.path === "app/js/invoice-tracker.js" && path === "fact") return args[2];
  if (/^(?:el|svg|element)$/.test(path) && /^[a-z][\w:-]*$/i.test(plain(args[0]?.text) ?? "")) return args[1];
}

function selectorProducers(file) {
  const values = [];
  const code = file.code;
  function collect(value, start, expression = false, prefix = "") {
    let candidates = [value];
    if (expression) candidates = classValues(value, code.slice(0, start));
    else if (value.includes("$" + "{")) {
      const quote = String.fromCharCode(96);
      candidates = classValues(quote + value + quote, code.slice(0, start));
    }
    for (const candidate of candidates) values.push({ value: candidate, prefix });
  }
  for (const tag of code.matchAll(/<[a-z][\w.:_-]*(?=\s|\/?>)(?:[^<>"'\x60]|"[^"]*"|'[^']*'|\x60[^\x60]*\x60)*>/gi)) {
    for (const match of tag[0].matchAll(/\s(?:class(?:Name)?|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}\n]*)\}|([^\s>]+))/g)) {
      collect(match[1] ?? match[2] ?? match[3] ?? match[4], tag.index + match.index, match[3] !== undefined);
    }
  }
  for (const [index, token] of (file.tokens ?? []).entries()) {
    if (/^(?:className|id)$/.test(token.value) && file.tokens[index - 1]?.value === "." && file.tokens[index + 1]?.value === "=") {
      collect(htmlAssignment(file, index + 1), token.start, true);
    }
  }
  for (const call of file.calls ?? []) {
    const { args, tokens } = call;
    const callModeButton = file.path === "app/js/call-mode.js" && call.path === "button";
    const props = callModeButton ? args[2] : domSelectorProps(file, call);
    if (props && tokens[props.first].value === "{" && tokens[props.first].pair === props.last) {
      for (const { first, last } of argumentRanges(tokens, props.first, props.last)) {
        const key = plain(tokens[first].value) ?? tokens[first].value;
        if (/^(?:class(?:Name)?|id)$/.test(key) && tokens[first + 1]?.value === ":" && last > first + 1) {
          collect(code.slice(tokens[first + 2].start, tokens[last].end), props.start, true, key === "id" ? "#" : ".");
        }
      }
    }
    if (callModeButton && args[1]) {
      collect(args[1].text, args[1].start, true, ".");
    }
    if (/\bclassList\.(?:add|toggle|replace|remove|contains)$/.test(call.path) || /^(?:querySelector(?:All)?|closest|matches|getElementById|setAttribute)$/.test(call.name)) {
      const attribute = plain(call.args[0]?.text);
      if (call.name === "setAttribute" && !["class", "id"].includes(attribute)) continue;
      const args = call.name === "setAttribute" ? call.args.slice(1, 2) : call.args;
      for (const arg of args) collect(arg.text, arg.start, true);
    }
  }
  return values;
}

function p08(context, add, { minCommentLines }) {
  for (const file of context.sources) {
    if (file.test && !file.fixture) {
      for (const { body, start, title } of assertionBodies(file)) {
        const comparisons = assertionOperands(file, start, body);
        const canonical = (text) => tokenize(text).tokens.map(({ value }) => value).join(" ");
        const tautology = comparisons.some(([left, right]) => canonical(left.text) === canonical(right.text));
        if (tautology) add(file, start, "tautological_test", "An assertion compares equivalent expressions.", title);
        else if (!reachesAssertion(file, body) && !/\b(?:snapshot|screenshot|check|verify)\s*\(|\.waitFor(?:Selector)?\s*\(|\bawait\s+[^;\n]*\.execute(?:TakeFirstOrThrow)?\s*\(/i.test(body)) {
          add(file, start, "test_without_assertions", "Test body has no visible assertions.", title);
        } else {
          const mocks = new Set([...body.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:(?:mock|vi|jest)\.fn|mock)\s*\(/g)].map((match) => match[1]));
          const fromMock = (text, depth = 0) => {
            const expression = text.trim().replace(/^await\s+/, "");
            const root = expression.match(/^([\w$]+)/)?.[1];
            if (!root || depth >= 5) return false;
            return mocks.has(root) && /^\w+\s*\(/.test(expression) || fromMock(initializer(body, root), depth + 1);
          };
          const assertions = file.calls.filter((call) => start <= call.at && call.end <= start + body.length && /^(?:assert\.|expect$)/.test(call.path));
          if (assertions.length && assertions.every((call) => call.args[0] && fromMock(call.args[0].text))) {
            add(file, start, "mock_only_test", "Assertions only inspect the local mock's return value.", title);
          }
        }
      }
    }
    let codeLines = 0;
    let start = 0;
    let previous = -2;
    for (const comment of file.comments) {
      const line = file.line(comment.start);
      if (line > previous + 1) codeLines = 0;
      for (const [offset, raw] of comment.value.split("\n").entries()) {
        const value = raw.replace(/^\s*\*?\s*/, "");
        const looksLikeCode = /^(?:(?:const|let|var|if|for|while|import|export|return|await|function|try|throw)\b|[\w$.]+\s*\(|[\w$]+\s*[:=]\s*\S).*?(?:[;{}]$|\([^)]*\)|\s=\s)/.test(value);
        if (!looksLikeCode) codeLines = 0;
        else {
          if (!codeLines) start = comment.start;
          codeLines++;
          if (codeLines === minCommentLines) add(file, start, "commented_code", `At least ${minCommentLines} consecutive comment lines resemble disabled code.`, value);
        }
        previous = line + offset;
      }
    }
  }
  const css = [...context.files.values()].filter((file) => file.path.endsWith(".css") && matches(file.path, context.config.cssPaths));
  if (!css.length) return;
  const values = new Set();
  const patterns = new Set();
  for (const file of context.files.values()) {
    if (file.test || file.fixture || !file.js && !/\.html?$/.test(file.path)) continue;
    for (const { value, prefix } of selectorProducers(file)) {
      for (const part of value.match(/[\w*-]+/g) ?? []) {
        if (part.includes("*")) {
          if (prefix !== "#" && /[a-z0-9]/i.test(part)) patterns.add(part);
        } else values.add(prefix + part);
      }
    }
  }

  const dynamicNames = [...patterns].map((pattern) => new RegExp("^" + pattern.split("*").map(quote).join(".*") + "$"));
  for (const file of css) {
    const clean = file.code.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));
    const reported = new Set();
    for (const match of clean.matchAll(/(?<=^|[{};])\s*([^{};]+)\{/g)) {
      const selector = match[1].trim();
      if (selector.startsWith("@") || selector.includes("@apply")) continue;
      for (const { text } of columnClauses(selector)) {
        const component = text.replace(/\[(?:[^\]"']|"[^"]*"|'[^']*')*\]|:not\([^)]*\)/g, "");
        for (const [, prefix, name] of component.matchAll(/(?:^|[^\w\\])([.#])([-_a-zA-Z][\w-]*)/g)) {
          if (reported.has(name) || values.has(name) || values.has(prefix + name) || dynamicNames.some((pattern) => pattern.test(name))) continue;
          reported.add(name);
          add(file, match.index + match[0].indexOf(match[1]), "unreferenced_css", `No markup or JS/TS string references selector name ${name}.`, name);
        }
      }
    }
  }
}

function declaredVersionRange(range) {
  const version = (value) => {
    const parts = value.split(".").map(Number);
    return parts[0] * 1e12 + (parts[1] ?? 0) * 1e6 + (parts[2] ?? 0);
  };
  return range.split(/\s*\|\|\s*/).map((part) => {
    const term = part.trim();
    if (!term || /^[x*]$/i.test(term)) return [0, Infinity];
    const hyphen = term.match(/^v?(\d+(?:\.\d+){0,2})\s+-\s+v?(\d+(?:\.\d+){0,2})$/);
    if (hyphen) {
      const upper = version(hyphen[2]);
      const precision = hyphen[2].split(".").length;
      return [version(hyphen[1]), upper + (precision === 1 ? 1e12 : precision === 2 ? 1e6 : 1) - 1];
    }
    const primitive = term.match(/^([~^=])?v?(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?$/i);
    if (primitive) {
      const [, prefix, major, minor, patch] = primitive;
      const min = version([major, minor, patch].filter((entry) => /^\d+$/.test(entry ?? "")).join("."));
      const step = minor === undefined || /^[x*]$/i.test(minor) || prefix === "^" && Number(major) > 0 ? 1e12
        : patch === undefined || /^[x*]$/i.test(patch) || prefix === "~" || prefix === "^" && Number(minor) > 0 ? 1e6 : 1;
      return [min, min - min % step + step - 1];
    }
    const constraints = [...part.matchAll(/([<>]=?)\s*v?(\d+(?:\.\d+){0,2})/g)];
    if (!constraints.length || part.replace(/([<>]=?)\s*v?(\d+(?:\.\d+){0,2})/g, "").trim()) return null;
    let min = 0;
    let max = Infinity;
    for (const [, operator, value] of constraints) {
      const point = version(value);
      if (operator.startsWith(">")) min = Math.max(min, point + Number(operator === ">"));
      else max = Math.min(max, point - Number(operator === "<"));
    }
    return [min, max];
  });
}

function disjointVersions(a, b) {
  if (a === b) return false;
  const left = declaredVersionRange(a);
  const right = declaredVersionRange(b);
  return left.every(Boolean) && right.every(Boolean)
    && left.every(([lo, hi]) => right.every(([otherLo, otherHi]) => hi < otherLo || otherHi < lo));
}

function p09(context, add) {
  const manifests = [...context.files.values()].filter((file) => basename(file.path) === "package.json" && !file.test && !file.fixture)
    .sort((a, b) => b.path.length - a.path.length);
  const inventory = new Map();
  for (const file of context.sources) {
    const owner = manifests.find((entry) => dirname(entry.path) === "." || file.path.startsWith(dirname(entry.path) + "/"));
    if (!owner) continue;
    if (!inventory.has(owner)) inventory.set(owner, []);
    inventory.get(owner).push(file);
  }
  const versions = new Map();
  for (const file of manifests) {
    let data;
    let lock;
    try {
      data = JSON.parse(file.code);
      const saved = context.files.get(join(dirname(file.path), "package-lock.json"));
      lock = saved && JSON.parse(saved.code);
    } catch {
      context.warnings.push({ code: "invalid_manifest", path: file.path, message: "Package manifest or lockfile is invalid JSON." });
      continue;
    }
    const declared = { ...data.dependencies, ...data.devDependencies, ...data.optionalDependencies };
    const packageLocation = (name) => Math.max(0, file.code.search(new RegExp(`"${quote(name)}"\\s*:\\s*"`)));
    const operations = new Map();
    for (const [name, version] of Object.entries(declared)) {
      if (typeof version !== "string") continue;
      if (!versions.has(name)) versions.set(name, []);
      const resolved = lock?.packages?.[`node_modules/${name}`]?.version ?? lock?.dependencies?.[name]?.version;
      versions.get(name).push({ file, version, resolved, at: packageLocation(name) });
    }
    for (const source of inventory.get(file) ?? []) {
      if (source.test || source.fixture || /(?:^|\/)(?:scripts|tools)\//.test(source.path)) continue;
      for (const [local, { name, specifier }] of source.bindingSources) {
        const pkg = packageName(specifier);
        const subpath = pkg && specifier.slice(pkg.length + 1);
        const operation = name === "default" ? subpath?.split("/").at(-1) : name;
        if (!operation || !declared[pkg] || !source.calls.some((call) => call.path === local)) continue;
        if (!operations.has(operation)) operations.set(operation, new Map());
        operations.get(operation).set(pkg, source);
      }
    }
    for (const [operation, packages] of operations) {
      if (packages.size < 2) continue;
      const names = [...packages.keys()].sort();
      add(file, packageLocation(names[0]), "overlapping_dependencies", `${names.join(" and ")} both supply ${operation} in this package.`, `${operation}:${names.join(",")}`,
        [...new Set(packages.values())].map((source) => item(source.path, 1)));
    }
  }
  for (const [name, entries] of versions) {
    const conflict = entries.flatMap((first, index) => entries.slice(index + 1).filter((other) =>
      first.resolved && other.resolved ? first.resolved !== other.resolved
        : disjointVersions(first.version, other.version)).map((other) => [first, other]))[0];
    if (!conflict) continue;
    const [first, other] = conflict;
    add(first.file, first.at, "workspace_version_skew", `${name} has conflicting versions across packages.`, name, [item(other.file.path, other.file.line(other.at))]);
  }
}

const stateField = /^(?:status|state|phase|outcome|[a-z]\w*_state)$/i;
const lifecycleField = /_(?:at|on)$|^(?:status|state|phase|outcome|claim_token|verdict)$/i;
const auditTimestamp = /^(?:created|updated|changed|inserted|modified|last_seen|refreshed|touched|seen|synced)_at$/i;
const subjectKey = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function modelsFor(context, subject, file) {
  const name = subject.split(".")[0];
  const key = subjectKey(name);
  const stem = subjectKey(basename(file.path).replace(/\.[^.]+$/, ""));
  return context.models.filter((model) => {
    const source = context.files.get(model.path).code;
    const modelName = subjectKey(model.module);
    const direct = modelName === key || modelName === stem || name.includes("_") && wordList([name]).test(source);
    if (direct && key.length >= 4) return true;
    return model.linked_from.some((path) => {
      if (basename(path) !== "SKILL.md") return false;
      const doc = context.files.get(path).code;
      return doc.split(/\n\s*\n/).some((part) => wordList([name]).test(part) && part.includes(basename(model.path)));
    });
  });
}

function objectFields(expression) {
  const { tokens } = tokenize(expression);
  if (tokens[0]?.value !== "{" || tokens[0].pair < 0) return [];
  return argumentRanges(tokens, 0, tokens[0].pair).flatMap(({ first, last }) => {
    const name = plain(tokens[first].value) ?? tokens[first].value;
    return identifier.test(name) && (tokens[first + 1]?.value === ":" || first === last) ? [{ name, start: tokens[first].start }] : [];
  });
}

function updateAssignments(snippet) {
  const text = maskSqlStrings(snippet.text);
  const pattern = new RegExp(`\\bupdate\\s+(${tableIdentifier})(?:\\s+(?:as\\s+)?\\w+)?\\s+set\\s+`, "gi");
  return [...text.matchAll(pattern)].flatMap((match) => {
    const start = match.index + match[0].length;
    const clauses = text.slice(start).split(/\b(?:where|from|returning)\b|;/i, 1)[0];
    return columnClauses(clauses).flatMap((part) => {
      const field = part.text.match(/^\s*(?:[\w"]+\.)?"?(\w+)"?\s*=/)?.[1]?.toLowerCase();
      return field ? [{ table: tableName(match[1]), field, at: snippet.start + start + part.start }] : [];
    });
  });
}

function lifecycleRecords(file) {
  const declaration = /\b(?:interface\s+(\w+)(?:\s+extends[^{}]+)?\s*|type\s+(\w+)\s*=\s*(?:Readonly\s*<\s*)?|(?:const|let)\s+(\w+)\s*=\s*)\{/g;
  return [...file.code.matchAll(declaration)].flatMap((match) => {
    const at = match.index + match[0].length - 1;
    const open = atOffset(file.tokens, at);
    if (file.tokens[open]?.start !== at || file.tokens[open].pair <= open) return [];
    const parts = [];
    for (let i = open + 1; i < file.tokens[open].pair; i++) {
      const token = file.tokens[i];
      parts.push(token);
      if (token.pair > i) i = token.pair;
    }
    const fields = [];
    let property;
    for (const [index, token] of parts.entries()) {
      const name = plain(token.value) ?? token.value;
      const optional = parts[index + 1]?.value === "?";
      const previous = parts[index - 1];
      const propertyStart = !previous || /^[;,]$|^readonly$/.test(previous.value)
        || /\n/.test(file.code.slice(previous.end, token.start));
      if (propertyStart && identifier.test(name) && parts[index + (optional ? 2 : 1)]?.value === ":") {
        property = { field: name, file, at: token.start };
        if (optional && (match[1] || match[2])) fields.push(property);
      } else if (property && /^(?:null|undefined)$/.test(token.value)) {
        fields.push(property);
        property = undefined;
      } else if ([";", ","].includes(token.value)) property = undefined;
    }
    return [{ name: match[1] ?? match[2] ?? match[3], at: match.index, fields }];
  });
}

function p10(context, add, { minBooleans, minStateWrites }) {
  const flag = /\b(?:is|has|can|should)[A-Z]\w*(?:\s*\??:\s*(?:boolean|true\s*\|\s*false)\b|\s*[:=]\s*(?:true|false)\b|(?=\s*,\s*set\w+\]\s*=\s*(?:React\.)?useState\s*(?:<boolean>)?\s*\(\s*(?:true|false)))/g;
  const stored = new Map();
  const lifecycle = new Map();
  const isLifecycle = (field) => lifecycleField.test(field) && !auditTimestamp.test(field);
  function record(map, key, file, at, field) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({ file, at, field });
  }
  function report(rule, signal, entries, fields = entries.length) {
    const [{ file, at }, ...rest] = entries;
    const models = modelsFor(context, signal, file);
    context.machines.push({ path: file.path, line: file.line(at), signal, sites: fields, model_paths: models.map((model) => model.path) });
    if (models.length) return;
    const message = rule === "implicit_transitions" ? `${signal} changes at ${fields} sites without a visible transition model.`
      : `${signal} has ${fields} coupled lifecycle fields or flags without a visible transition model.`;
    add(file, at, rule, message, signal, rest.slice(0, 12).map((entry) => item(entry.file.path, entry.file.line(entry.at))));
  }
  function store(file, table, field, at) {
    if (stateField.test(field)) record(stored, `${table}.${field}`, file, at);
    const subject = lifecycle.get(table);
    if (subject?.fields.has(field)) subject.writes.push({ file, at });
  }
  for (const table of context.schema.tables.values()) {
    const fields = new Map();
    for (const [field, location] of table.columns) {
      if (!isLifecycle(field)) continue;
      const declaration = location.declaration ?? "";
      const nullable = table.sql ? !/\b(?:not\s+null|primary\s+key)\b/i.test(declaration)
        : /\?\s*:|\b(?:null|undefined)\b/.test(declaration);
      if (nullable) fields.set(field, location);
    }
    lifecycle.set(table.name, { fields, writes: [], file: table.file, at: table.at });
  }
  const schemaSubjects = new Set([...lifecycle.keys()].map(subjectKey));
  for (const file of context.production) {
    for (const snippet of file.sql) {
      for (const { table, field, at } of updateAssignments(snippet)) store(file, table, field, at);
    }
    for (const call of file.calls) {
      if (call.name !== "updateTable") continue;
      const target = tableArguments(file, call)[0];
      if (!target) continue;
      const set = chain(call).find((step) => step.name === "set");
      for (const arg of set?.args ?? []) {
        for (const field of objectFields(arg.text.trim())) store(file, tableName(target), field.name, arg.start + field.start);
      }
    }
    const writes = [];
    for (const [index, token] of file.tokens.entries()) {
      const next = file.tokens[index + 1];
      if (stateField.test(token.value) && file.tokens[index - 1]?.value === "." && next?.value === "="
        && /^[\x22']/.test(file.tokens[index + 2]?.value ?? "")) {
        writes.push({ start: token.start, key: `${file.tokens[index - 2]?.value}.${token.value}`, value: file.tokens[index + 2].value });
      }
    }
    for (const call of file.calls) {
      if (!/^set(?:Status|Phase|State)$/.test(call.path)) continue;
      const value = plain(call.args[0]?.text);
      if (value && /^[\w-]+$/.test(value)) writes.push({ start: call.at, key: call.path, value });
    }
    const owners = covering(file.functions, writes);
    const grouped = new Map();
    for (const entry of writes) {
      const owner = owners.get(entry);
      const component = file.functions.find((fn) => fn !== owner && fn.bodyStart <= entry.start && entry.start < fn.end
        && new RegExp(`\\b(?:const|let)\\s*\\[[^\\]]*\\b${quote(entry.key)}\\b[^\\]]*\\]\\s*=\\s*(?:React\\.)?useState\\b`).test(fn.body));
      const key = `${(component ?? owner)?.start ?? 0}:${entry.key}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ file, at: entry.start, field: entry.key, value: entry.value });
    }
    for (const entries of grouped.values()) {
      if (entries.length >= minStateWrites && new Set(entries.map((entry) => entry.value)).size >= 2) report("implicit_transitions", entries[0].field, entries);
    }
    for (const fn of file.functions) {
      const names = [...new Set([...fn.body.matchAll(flag)].map((match) => match[0].match(/^[\w$]+/)[0]))].sort();
      const condition = /\b(?:if|while)\s*\(([^\n]{0,200})\)|([^\n;]{1,180}(?:&&|\|\|)[^\n;]{1,180})/g;
      if (names.length >= minBooleans && [...fn.body.matchAll(condition)].some((match) => names.filter((name) => wordList([name]).test(match[0])).length >= minBooleans)) {
        report("coupled_flags", names.join(", "), [{ file, at: fn.bodyStart }], names.length);
      }
    }
    for (const { name, at, fields } of lifecycleRecords(file)) {
      const distinct = new Map(fields.filter(({ field }) => isLifecycle(field)).map((entry) => [entry.field, entry]));
      if (distinct.size >= minBooleans && !schemaSubjects.has(subjectKey(name))) {
        report("coupled_lifecycle_fields", name, [{ file, at }, ...distinct.values()], distinct.size);
      }
    }
  }
  for (const [signal, entries] of stored) if (entries.length >= minStateWrites) report("implicit_transitions", signal, entries);
  for (const [table, { file, at, fields, writes }] of lifecycle) {
    if (fields.size >= minBooleans) report("coupled_lifecycle_fields", table, [{ file, at }, ...fields.values(), ...writes], fields.size);
  }
}

function plainDocPath(text) {
  return /^(?:\.\/)?[\w.@-]+\/[\w./@-]+\.(?:[cm]?[jt]sx?|md|json|sql|tla|css|html|sh|py|ya?ml|toml)(?::\d+(?:[-–]\d+)?)?$/i.test(text)
    ? text.replace(/^\.\//, "").replace(/:\d+(?:[-–]\d+)?$/, "") : null;
}

function enumContracts(context) {
  const enums = new Map();
  for (const { sql } of context.schema.ddl) {
    for (const match of sql.matchAll(/\bcreate\s+type\s+(?:next\.)?"?(\w+)"?\s+as\s+enum\s*\(([^)]+)\)/gi)) {
      enums.set(match[1], new Set([...match[2].matchAll(/'([^']+)'/g)].map((value) => value[1])));
    }
  }
  for (const file of context.production) {
    if (!/\b(?:enum|type)\s+[\w$]+/.test(file.code)) continue;
    for (const match of file.code.matchAll(/\b(?:enum\s+([\w$]+)\s*\{([^}]+)\}|type\s+([\w$]+)\s*=((?:\s*\|?\s*["'][\w -]+["']){2,}))/g)) {
      const values = new Set([...(match[2] ?? match[4]).matchAll(/["']([^"']+)["']/g)].map((value) => value[1]));
      const name = match[1] ?? match[3];
      if (values.size && !enums.has(name)) enums.set(name, values);
    }
  }
  return enums;
}

function markdownText(source) {
  let fence;
  return source.replace(/^.*$/gm, (line) => {
    const marker = line.match(/^\s{0,3}(\x60{3,}|~{3,})/);
    const inside = Boolean(fence);
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.trim().slice(marker[1].length).trim()) fence = undefined;
    return inside || marker ? line.replace(/./g, " ") : line;
  }).replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, " "));
}

function markdownAnchors(source) {
  const used = new Map();
  const anchors = new Set();
  const slug = (text) => text.toLowerCase().trim().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}_ -]/gu, "").replace(/ /g, "-");
  for (const match of markdownText(source).matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$|^([^\n]+)\n {0,3}(?:={2,}|-{2,})\s*$|\b(?:id|name)\s*=\s*["']([^"']+)["']/gm)) {
    if (match[3]) anchors.add(match[3]);
    else {
      const id = slug(match[1] ?? match[2]);
      const count = used.get(id) ?? 0;
      anchors.add(count ? `${id}-${count}` : id);
      used.set(id, count + 1);
    }
  }
  return anchors;
}

function p11(context, add, { minRestatedFields }) {
  const method = "(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)";
  const rootDirectories = new Set([...context.paths].map((path) => path.split("/")[0]));
  const enums = enumContracts(context);
  const anchors = new Map();
  for (const file of context.files.values()) {
    if (!matches(file.path, context.config.docsPaths) || matches(file.path, context.config.archivedDocs)) continue;
    const markdown = markdownText(file.code);
    const seen = new Set();
    function stale(value, at, reason) {
      if (seen.has(value)) return;
      seen.add(value);
      add(file, at, "stale_reference", reason, value);
    }
    for (const link of markdown.matchAll(/!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+["'][^)\n]+["'])?\s*\)|^\s{0,3}\[[^\]\n]+\]:\s*(<[^>\n]+>|\S+)/gm)) {
      const value = (link[1] ?? link[2]).replace(/^<|>$/g, "");
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/(?!$))/i.test(value)) continue;
      let [path, anchor] = value.split("#", 2);
      try { path = decodeURIComponent(path); anchor = anchor && decodeURIComponent(anchor); } catch { continue; }
      const target = path ? normalizePath(join(dirname(file.path), path)) : file.path;
      if (!context.paths.has(target) && ![...context.paths].some((entry) => entry.startsWith(target.replace(/\/$/, "") + "/"))) {
        stale(value, link.index, "Relative Markdown link has no repository destination.");
      } else if (anchor && /\.(?:md|html?)$/i.test(target) && context.files.has(target)) {
        if (!anchors.has(target)) anchors.set(target, markdownAnchors(context.files.get(target).code));
        if (!anchors.get(target).has(anchor)) stale(value, link.index, "Markdown link points to a missing anchor.");
      }
    }
    for (const match of markdown.matchAll(/(?<!\x60)\x60([^\x60\n]+)\x60(?!\x60)/g)) {
      const inline = match[1].trim();
      const explicitRoute = inline.match(new RegExp("^" + method + "\\s+(/api/[^\\s]+)$", "i"));
      const value = explicitRoute?.[2] ?? inline;
      const path = plainDocPath(value);
      const lineStart = markdown.lastIndexOf("\n", match.index) + 1;
      const lineEnd = markdown.indexOf("\n", match.index);
      const line = markdown.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
      const leading = markdown.slice(lineStart, match.index);
      const heading = markdown.slice(0, match.index).match(/^#{1,6}\s+(.+)$/gm)?.at(-1) ?? "";
      if (/\b(?:Foreman|tools-graph)(?:['’]s)?\s*$/i.test(leading)
        || /\b(?:retired|historical|at (?:the|this) (?:historical )?pin|used to|previous drawing|at commit|planned write|will add|write ownership|refus(?:e|ed|al)|returns? (?:401|403|404)|absent)\b/i.test(line)
        || /\b(?:historical|ownership|old import|original inventory)\b/i.test(heading)) continue;
      const knownRoot = path && (rootDirectories.has(path.split("/")[0]) || /^(?:app|engine|src|schema|scripts|docs|packages)\//.test(path));
      if (knownRoot && !/\/next-database\.d\.ts$/.test(path)
        && ![path, join(dirname(file.path), path), path.startsWith("src/") ? join("app", path) : ""].some((entry) => context.paths.has(normalizePath(entry)))) {
        stale(value, match.index, "Backticked file reference has no matching repository source.");
      }
      if (/^\/api\/[\w/.:{}*?-]+$/.test(value)) {
        const stated = explicitRoute?.[1].toUpperCase() ?? leading.match(new RegExp(`\\b${method}\\s*(?:to|from|at)?\\s*\\x60?\\s*$`))?.[1];
        const found = context.routes.some((route) => (!stated || stated === route.method || route.method === "ALL" && !route.route.endsWith("*")) && sameRoute(route.route, value));
        if (!found && (stated || !value.endsWith("*") && !context.routes.some((route) => route.route.startsWith(value + "/")))) {
          stale(stated ? `${stated} ${value}` : value, match.index, "Documented route has no matching registration.");
        }
      }
      const table = /^next\.[\w]+$/.test(value) && /\b(?:table|select|insert|update|delete|from|join|policy|schema)\b/i.test(leading);
      if (table && context.schema.tables.size && !context.schema.tables.has(tableName(value))) stale(value, match.index, "Backticked table has no canonical declaration.");
    }
    const repeated = new Set();
    for (const paragraph of markdown.matchAll(/[^\n]+(?:\n[^\n]+)*/g)) {
      const entries = new Set([...paragraph[0].matchAll(/\x60([\w -]+)\x60/g)].map((entry) => entry[1]));
      if (entries.size < minRestatedFields) continue;
      const names = new Set([...paragraph[0].matchAll(/\b[\w$]+\b/g)].map((entry) => entry[0]));
      const lead = /^\s*\|/.test(paragraph[0])
        ? markdown.slice(0, paragraph.index).trimEnd().split(/\n\s*\n/).at(-1) ?? "" : "";
      const near = `${lead}\n${paragraph[0]}`;
      if (!/\b(?:table|fields|columns|contains|enum|contract)\b/i.test(near)) continue;
      for (const table of context.schema.tables.values()) {
        if (!new RegExp("\x60(?:next\\.)?" + quote(table.name) + "\x60", "i").test(near) || repeated.has(`table:${table.name}`)
          || [...entries].filter((field) => table.columns.has(field)).length < minRestatedFields) continue;
        repeated.add(`table:${table.name}`);
        add(file, paragraph.index, "duplicated_schema_prose", `Markdown repeats fields from canonical table ${table.name}.`, table.name);
      }
      for (const name of names) {
        const values = enums.get(name);
        if (!values || repeated.has(name) || [...values].filter((value) => entries.has(value)).length < minRestatedFields) continue;
        repeated.add(name);
        add(file, paragraph.index, "duplicated_enum_prose", `Markdown repeats values from canonical enum ${name}.`, name);
      }
    }
  }
}

function p12(context, add) {
  const map = context.featureMap;
  if (!map.path) {
    context.warnings.push({ code: "feature_map_missing", message: "Feature Map coverage could not be assessed. No configured map exists." });
    return;
  }
  const mapFile = context.files.get(map.path) ?? makeFile(map.path, "", null);
  const routeMatch = (entry, route) => {
    const [, method, path] = entry.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|PAGE|ALL)\s+(.+)$/i) ?? [];
    return (!method || method.toUpperCase() === route.method) && sameRoute(path ?? entry, route.route);
  };
  const allRoutes = new Set();
  const allTables = new Set();
  for (const feature of map.features) {
    const offset = Math.max(0, mapFile.code.indexOf(JSON.stringify(feature.id)));
    for (const route of feature.routes ?? []) {
      const actual = context.routes.filter((candidate) => routeMatch(route, candidate));
      for (const candidate of actual) allRoutes.add(candidate);
      if (!actual.length) add(mapFile, offset, "ghost_feature_route", `Feature ${feature.id} references a route missing from source.`, `${feature.id}:${route}`);
    }
    for (const entry of feature.tables ?? []) {
      const table = tableName(entry);
      allTables.add(table);
      if (!context.schema.tables.has(table)) add(mapFile, offset, "ghost_feature_table", `Feature ${feature.id} references a table missing from canonical schema.`, `${feature.id}:${table}`);
    }
    const tests = (feature.tests ?? []).filter((entry) => context.tests.some((test) => test.path === entry || matches(test.path, [entry])));
    if (!tests.length) add(mapFile, offset, "untested_feature", `Feature ${feature.id} has no mapped test present in source.`, feature.id);
    for (const entry of feature.tests ?? []) {
      if (!tests.includes(entry)) add(mapFile, offset, "ghost_feature_test", `Feature ${feature.id} references a missing test.`, `${feature.id}:${entry}`);
    }
  }
  for (const route of context.routes) {
    if (!allRoutes.has(route)) add(context.files.get(route.path), null, "unmapped_route", `${route.method} ${route.route} is absent from the Feature Map.`, `${route.method}:${route.route}`, [item(map.path, 1)], route.line);
  }
  for (const table of context.schema.tables.values()) {
    if (!allTables.has(table.name)) add(table.file, table.at, "unmapped_table", `Canonical table ${table.name} is absent from the Feature Map.`, table.name, [item(map.path, 1)]);
  }
}

function tenantTable(table) {
  return /^(?:tenant|portal)(?:_|$)/.test(table.name) || [...table.columns.keys()].some((name) =>
    /^(?:tenant_id|organization_id|workspace_id|portal_account_id)$/.test(name));
}

function portalObjectAccess(route, config) {
  if (!route.mountedAs.some(({ route: path }) => /(?:^|\/)(?:client-)?portal(?:\/|$)/.test(path)) && !hasCalls(route.body, config.portalGuards)) return [];
  const handler = route.args.at(-1);
  const target = functionTarget(route.file, handler?.text.trim());
  const file = target?.file ?? route.file;
  const range = target?.fn ?? handler;
  if (!range) return [];
  const body = file.code.slice(range.start, range.end);
  const ids = [...body.matchAll(/\b(?:const|let)\s+(\w+)(?:\s*:[^=;\n]+)?\s*=\s*(?:await\s+)?\w+\.req\.param\s*\(/g)].map((match) => match[1]);
  const session = [...body.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?(?:readSession|requirePortalSession|requireTenantSession)\s*\(/g)].map((match) => match[1]);
  const scopeName = "(?:party|portal_account|tenant|organization|workspace|owner|partner)_id";
  const scopeField = new RegExp(`(?:^|\\.)${scopeName}$`, "i");
  const scopeQualifier = /^(?:ctx|context)\.session\b/;
  const trusted = (text) => session.some((name) => new RegExp(`^\\s*${quote(name)}\\s*\\.`).test(text)) || scopeQualifier.test(text.trim());
  const trustedAliases = [...body.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*([\w$.]+)\s*(?:;|\n)/g)]
    .filter(([, , value]) => trusted(value)).map(([, name]) => name);
  const isOwned = (value) => trusted(value) || trustedAliases.includes(value.trim());
  return file.queries.filter((query) => {
    if (!nestedIn(range, query) || !(/\.req\.param\s*\(/.test(query.text) || ids.length && wordList(ids).test(query.text))) return false;
    if (query.steps) {
      const predicate = query.steps.some((step) => step.name === "where" && scopeField.test(plain(step.args[0]?.text) ?? "")
        && plain(step.args[1]?.text) === "=" && isOwned(step.args[2]?.text ?? ""));
      const keyedInsert = query.steps.some((step) => step.name === "values" && step.args.some((arg) =>
        [...arg.text.matchAll(new RegExp(`\\b${scopeName}\\s*:\\s*([\\w$.]+)`, "gi"))].some((entry) => isOwned(entry[1]))));
      return !predicate && !keyedInsert;
    }
    return !query.interpolations?.some(({ text, prefix }) => isOwned(text) && new RegExp(`\\b${scopeName}["']?\\s*=\\s*$`, "i").test(prefix));
  }).map((query) => ({ file, query }));
}

function p13(context, add) {
  const { config, registrations } = context;
  const auth = callList(config.authGuards);
  const middleware = wordList(config.authGuards);
  const handlerAllow = new Set(config.publicHandlers);
  const routerAllow = new Set(config.publicRouters);
  const fallback = registrations.some((route) => route.method === "ALL" && route.path === "/api/engine/*" && /\b401\b/.test(route.body));
  for (const route of registrations) {
    if (route.engine) {
      for (const { file, query } of portalObjectAccess(route, config)) {
        add(file, query.at, "unscoped_object_access", `${route.method} ${route.mountedAs[0].route} accesses a request-selected object without a visible session scope.`,
          `${route.method}:${route.path}:${normalize(query.text).slice(0, 110)}`);
      }
    }
    if (!route.engine || routerAllow.has(route.router) || route.args.some((arg) => handlerAllow.has(arg.text.trim()))) continue;
    if (route.method === "ALL" && route.path.endsWith("*") && (/\b401\b/.test(route.body) || auth.test(route.body))) continue;
    const localGuard = auth.test(route.body) || route.args.slice(0, -1).some((arg) => middleware.test(arg.text))
      || config.portalGuards.length > 0 && config.portalGuards.every((name) => hasCalls(route.body, [name]));
    const tokenRoute = fallback && route.mountedAs.some(({ route: path }) => /^\/api\/engine\/doc\/(?:link(?:\/|$)|mcp\b)/.test(path));
    const tokenGuard = tokenRoute && (
      hasCalls(route.body, config.tokenChecks)
      || /\b(?:authorization|bearer|linkToken|link_token)\b/i.test(route.body) && /\b(?:401|403)\b/.test(route.body)
      || route.args.some((arg) => {
        const binding = route.file.importBindings.get(arg.text.trim());
        return binding && matches(binding.file.path, config.tokenPaths) && (
          hasCalls(binding.file.code, config.tokenChecks)
          || /\b(?:authorization|bearer|linkToken|link_token)\b/i.test(binding.file.code) && /\b(?:401|403)\b/.test(binding.file.code));
      }));
    if (localGuard || tokenGuard) continue;
    const unguarded = route.mountedAs.filter(({ route: path, guarded }) => !guarded && !matches(`${route.method} ${path}`, config.publicRoutes));
    if (unguarded.length) {
      add(route.file, route.call.at, "unguarded_route", `${route.method} ${unguarded[0].route} has no visible auth on its registration path.`, `${route.method} ${route.path}`);
    }
  }
  const allSql = context.schema.ddl.map(({ sql }) => sql).join("\n");
  const policyStatement = new RegExp(`\\b(create|alter|drop)\\s+policy\\s+(?:if\\s+exists\\s+)?("[^"]+"|\\w+)\\s+on\\s+(${tableIdentifier})([^;]*)`, "gi");
  const constantPredicate = /\b(?:using|with\s+check)\s*(?:\(\s*)+(?:true(?:\s*::\s*boolean)?|1\s*=\s*1)(?:\s*\))+(?=\s*(?:with\s+check\b|$))/i;
  function reportUnsafePolicy(file, match) {
    const name = tableName(match[3]);
    const table = context.schema.tables.get(name);
    const roles = match[4].match(/\bto\s+([\s\S]*?)(?=\b(?:using|with\s+check)\b|$)/i);
    if (!tenantTable(table ?? { name, columns: new Map() }) && roles && !/\bpublic\b/i.test(roles[1])) return;
    const policy = match[2].toLowerCase();
    add(file, match.index, "permissive_rls_policy", `Policy ${policy} on ${name} uses a constant true row predicate.`, `${name}:${policy}`);
  }
  for (const file of context.files.values()) {
    if (!file.path.endsWith(".sql") || !matches(file.path, config.migrationPaths) || matches(file.path, config.schemaPaths)) continue;
    for (const match of maskSqlComments(file.code).matchAll(policyStatement)) {
      if (match[1].toLowerCase() === "create" && !/\bas\s+restrictive\b/i.test(match[4]) && constantPredicate.test(match[4])) reportUnsafePolicy(file, match);
    }
  }
  if (!context.schema.ddl.length) return;
  const unsafePolicies = new Map();
  const enabled = new Map();
  const policies = new Map();
  for (const match of allSql.matchAll(new RegExp(`\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(${tableIdentifier})\\s+(enable|disable)\\s+row\\s+level\\s+security`, "gi"))) {
    enabled.set(tableName(match[1]), match[2].toLowerCase() === "enable");
  }
  for (const { file, sql } of context.schema.ddl) {
    for (const match of sql.matchAll(policyStatement)) {
      const table = tableName(match[3]);
      const policy = match[2].toLowerCase();
      if (!policies.has(table)) policies.set(table, new Set());
      const key = `${table}:${policy}`;
      if (match[1].toLowerCase() === "drop") {
        policies.get(table).delete(policy);
        unsafePolicies.delete(key);
      } else if (!/\bas\s+restrictive\b/i.test(match[4])) {
        policies.get(table).add(policy);
        if (constantPredicate.test(match[4])) unsafePolicies.set(key, { file, match });
        else if (/\b(?:using|with\s+check)\b/i.test(match[4])) unsafePolicies.delete(key);
      }
    }
  }
  for (const { file, match } of unsafePolicies.values()) reportUnsafePolicy(file, match);
  const dynamicPolicies = new Set();
  for (const block of allSql.matchAll(/\bdo\s+(\$[\w]*\$)([\s\S]*?)\1/gi)) {
    if (!/\benable\s+row\s+level\s+security\b/i.test(block[2]) || !/\bcreate\s+policy\b/i.test(block[2])) continue;
    for (const match of block[2].matchAll(/'(?:next\.)?([\w]+)'\s*::\s*regclass\b/gi)) dynamicPolicies.add(match[1]);
  }
  const portalTransaction = config.portalGuards.includes("portalTransaction")
    && context.production.some((file) => hasCalls(file.code, ["portalTransaction"]));
  for (const table of context.schema.tables.values()) {
    if (!table.sql || enabled.get(table.name) && policies.get(table.name)?.size) continue;
    const tenant = tenantTable(table);
    const wasConfigured = enabled.has(table.name) || policies.has(table.name);
    if (!tenant && !wasConfigured) continue;
    const explicitPortalRole = [...allSql.matchAll(/\bgrant\s+[\w, ]+\s+on\s+(?:table\s+)?([^;]+?)\s+to\s+(portal_\w+)[^;]*;/gi)]
      .some((match) => match[1].split(",").some((value) => tableName(value.trim()) === table.name));
    const portalView = [...allSql.matchAll(/\bcreate\s+(?:or\s+replace\s+)?view\s+(?:next\.)?"?(portal_\w+)"?[^;]*;/gi)]
      .some((match) => new RegExp(`\\b(?:from|join)\\s+(?:next\\.)?"?${quote(table.name)}"?\\b`, "i").test(match[0])
        && new RegExp(`\\bgrant\\b[^;]*\\b${quote(match[1])}\\b[^;]*\\bto\\s+portal_\\w+`, "i").test(allSql));
    if (dynamicPolicies.has(table.name) || (explicitPortalRole || portalView) && portalTransaction) continue;
    add(table.file, table.at, "incomplete_rls", `Canonical table ${table.name} lacks ${enabled.get(table.name) ? "an active permissive RLS policy" : "visible RLS enablement or a portal boundary"}.`, table.name);
  }
}

function fetchBinding(file, call) {
  const before = file.code.slice(Math.max(0, call.start - 180), call.start);
  const binding = before.match(/(?:^|[;{}\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:\(\s*)?(await\s+)?$/);
  return { name: binding?.[1], awaited: Boolean(binding?.[2]) || /\bawait\s*\(*\s*$/.test(before), before };
}

function catchDiscards(body, param) {
  const code = body.trim();
  if (/\b(?:throw|console\.\w+|(?:log|logger|report|telemetry)\.\w+|captureException|reportError)\b/.test(code)) return false;
  return !param || !wordList([param]).test(code);
}

function parseFallback(text) {
  return /^\s*\{?\s*(?:return\s+)?(?:null|false)\s*;?\s*\}?\s*$/.test(text);
}

function intentionalCatch(file, entry, body) {
  const original = file.source.slice(entry.bodyStart, entry.end);
  if (/\b(?:best[- ]effort|private[- ]mode|already (?:closed|gone)|storage (?:is )?(?:unavailable|disabled)|ignored (?:cleanup|teardown))\b/i.test(original)) return true;
  if (!parseFallback(body)) return false;
  const tryCalls = file.calls.filter((call) => call.start >= entry.tryStart && call.end <= entry.tryEnd);
  return tryCalls.length > 0 && tryCalls.every((call) => call.path === "JSON.parse" || isConstructor(call, "URL") || /^(?:decodeURI(?:Component)?|atob)$/.test(call.path));
}

function guardedRequestBody(file, call, config) {
  const read = call.previous;
  if (!read || !/(?:^|\.)(?:json|formData)$/.test(read.path) || read.args.length
    || !/^\(\s*\)\s*=>\s*(?:undefined|null)$/.test(call.args[0].text.trim())) return false;
  const { name } = fetchBinding(file, call);
  const end = call.fn?.bodyEnd ?? file.code.length;
  const guard = name && new RegExp(`\\b(?:if\\s*\\(\\s*!\\s*${quote(name)}(?![\\w$.])|typeof\\s+${quote(name)}\\s*[!=])`);
  if (guard && guard.test(file.code.slice(call.end, end))) return true;
  return file.calls.some((consumer) => consumer.end <= end && consumer.args.some((arg, index) => {
    if (!nestedIn(arg, call) && !(name && consumer.start >= call.end && arg.text.trim() === name)) return false;
    if (validationCall(consumer, config)) return true;
    const target = callTarget(file, consumer);
    const parameter = target && parameterName(target.fn.parameters[index] ?? "");
    return parameter && target.file.calls.some((validator) => validator.fn === target.fn && validationCall(validator, config)
      && validator.args.some((input) => input.text.trim() === parameter));
  }));
}

function responseChecked(name, text) {
  return Boolean(name && new RegExp(`\\b${quote(name)}\\s*(?:\\?\\.|\\.)(?:ok|status)\\b|\\{[^{}]*\\b(?:ok|status)\\b[^{}]*\\}\\s*=\\s*${quote(name)}\\b`).test(text));
}

function isDiscardBody(entry, body) {
  if (!entry.statements) return /^\s*\{\s*(?:return\s*(?:\[\s*\]|null|false|undefined|void\s+0)?\s*;?|continue\s*;?|break\s*;?)?\s*\}$/.test(body);
  return entry.statements.every((statement) => {
    if (["EmptyStatement", "ContinueStatement", "BreakStatement"].includes(statement.type)) return true;
    if (statement.type !== "ReturnStatement") return false;
    const argument = statement.argument;
    return !argument || argument.type === "Literal" && (argument.value === null || argument.value === false)
      || argument.type === "Identifier" && argument.name === "undefined"
      || argument.type === "ArrayExpression" && !argument.elements.length
      || argument.type === "UnaryExpression" && argument.operator === "void" && argument.argument.value === 0;
  });
}

function p14(context, add) {
  for (const file of context.production) {
    for (const entry of file.catches) {
      const body = file.code.slice(entry.bodyStart, entry.end);
      if (catchDiscards(body, entry.param) && !intentionalCatch(file, entry, body)
        && isDiscardBody(entry, body)) {
        add(file, entry.start, "swallowed_exception", "Catch discards the exception without logging or rethrowing.", `${entry.fn?.name ?? ""}:${normalize(body)}`);
      }
    }
    for (const call of file.calls) {
      if (call.name === "catch" && call.args[0]) {
        const callback = call.args[0].text;
        const arrow = callback.match(/^(?:async\s+)?(?:\(\s*([\w$]*)[^)]*\)|([\w$]+))\s*=>\s*([\s\S]+)$/);
        if (arrow && catchDiscards(arrow[3], arrow[1] || arrow[2])
          && /^\s*(?:\{\s*(?:return\s*)?)?(?:\[\s*\]|null|false|undefined|void\s+0)?\s*;?\s*\}?\s*$/.test(arrow[3])
          && !guardedRequestBody(file, call, context.config)
          && !/\bbest[- ]effort\b/i.test(file.source.slice(call.start, call.end + 60))) {
          add(file, call.at, "swallowed_rejection", "Promise catch discards the rejection without logging or rethrowing.", call.fn?.name ?? "");
        }
      }
      if (!fetchCall(call)) continue;
      const { name, awaited, before } = fetchBinding(file, call);
      const body = file.code.slice(call.end, call.fn?.bodyEnd ?? file.code.length);
      const then = call.next?.name === "then" ? call.next : undefined;
      const all = !name && file.calls.find((outer) => outer.path === "Promise.all" && nestedIn(outer, call));
      const response = then?.args[0]?.text.match(/^(?:async\s+)?\(?\s*(\w+)/)?.[1];
      const responseList = all && file.code.slice(Math.max(0, all.start - 240), all.start).match(/(?:const|let)\s*\[([^\]]+)\]\s*=\s*await\s*$/)?.[1];
      const listIndex = all && file.calls.filter((entry) => fetchCall(entry) && nestedIn(all, entry)).indexOf(call);
      const listName = responseList && responseList.split(",")[listIndex]?.trim();
      if (!awaited && !then && !all) continue;
      const checked = responseChecked(name ?? listName ?? response, then?.args[0]?.text ?? body);
      const forwarded = name && new RegExp(`\\b(?:return\\s+${quote(name)}\\b(?!\\s*(?:\\.|\\?\\.))|(?:assert|require|check|ensure|validate)[\\w$]*\\s*\\(\\s*${quote(name)}\\b)`, "i").test(body);
      if (checked || forwarded || !then && !all && !name && /\breturn\s+(?:await\s+)?$/.test(before) || /^\s*\)*\s*\.\s*(?:ok|status)\b/.test(body)) continue;
      add(file, call.at, "unchecked_fetch_status", "Fetch response has no visible status check.", `${call.fn?.name ?? ""}:${call.args[0]?.text ?? ""}`);
    }
  }
}

function queries(file) {
  const found = [];
  for (const call of file.calls) {
    if (!/^(?:execute|executeTakeFirst|executeTakeFirstOrThrow|stream)$/.test(call.name)) continue;
    const steps = chain(call).filter((step) => step.end <= call.end);
    const start = steps.find((step) => tableReads.test(step.name));
    if (!start) continue;
    const text = file.code.slice(start.start, call.end);
    const select = start.name === "selectFrom";
    const single = /^executeTakeFirst/.test(call.name) || steps.some((step) => step.name === "limit")
      || /\b(?:countAll|count|exists|sum|avg|min|max|jsonArrayFrom|jsonObjectFrom)\s*\(|\.where\(\s*["'](?:\w+\.)?id["']\s*,\s*["']=["']/.test(text);
    found.push({ start: start.start, at: start.at, end: call.end, text, call, steps, table: tableArguments(file, start)[0], select, bounded: single, write: /^(?:insertInto|updateTable|deleteFrom|mergeInto)$/.test(start.name) });
  }
  for (const snippet of file.sql) {
    if (snippet.standalone) continue;
    const text = snippet.text;
    const select = /^\s*(?:select|with)\b/i.test(text) && /\bfrom\b/i.test(text) && !sqlWrite.test(text);
    const end = snippet.start + text.length;
    const execution = file.code.slice(end + 1, end + 85).match(/^\s*\.\s*(executeTakeFirst(?:OrThrow)?|execute)\b/);
    found.push({ start: snippet.start, at: snippet.start, end, text, interpolations: snippet.interpolations, table: sqlRelations(text)[0]?.table, select, bounded: boundedSql.test(text) || /^executeTakeFirst/.test(execution?.[1] ?? ""), write: sqlWrite.test(text) });
  }
  return found;
}

function nestedIn(range, inner) {
  return range.start <= inner.start && range.end >= inner.end;
}

function scopedSelect(query, indexes) {
  const table = tableName((query.table ?? "").split(/\s/)[0]);
  const indexed = indexes.get(table);
  const scoped = (name) => name && (/(?:^id$|_id$)/i.test(name) || indexed?.has(name.toLowerCase()));
  if (query.steps) {
    if (query.steps.some((step) => /^orWhere/.test(step.name))) return false;
    return query.steps.some((step) => step.name === "where" && scoped(plain(step.args[0]?.text)?.split(".").at(-1)) && plain(step.args[1]?.text) === "=");
  }
  const predicate = query.text.match(/\bwhere\b([\s\S]*?)(?:\border\s+by\b|\bgroup\s+by\b|\breturning\b|$)/i)?.[1];
  if (!predicate || /\bor\b/i.test(maskSqlStrings(predicate))) return false;
  return [...maskSqlStrings(predicate).matchAll(/(?<![\w.])(?:[\w"]+\.)?"?(\w+)"?\s*=(?!=)/g)].some((match) => scoped(match[1]));
}

function durableObjectFetch(file, call) {
  if (call.name !== "fetch") return false;
  return /^(?:get|getByName)$/.test(call.previous?.name ?? "") ||
    new RegExp(`\\b(?:const|let)\\s+${quote(call.path.split(".")[0])}\\s*=\\s*[^;\\n]+\\.(?:get|getByName)\\s*\\(`).test(localScope(file, call));
}

function isDurableForward(file, call) {
  if (call.name !== "fetch") return false;
  if (/\bupgrade["']?\s*:\s*["']websocket["']/i.test(atCall(file, call))) return true;
  if (!durableObjectFetch(file, call)) return false;
  const request = call.args[0]?.text.trim();
  return request && call.fn?.parameters.some((param) => parameterName(param) === request && /:\s*Request\b/.test(param))
    || /(?:\bupgrade\b.{0,100}\bwebsocket\b|\bwebsocket\b.{0,100}\bupgrade\b)/is.test(localScope(file, call));
}

function p15(context, add) {
  for (const file of context.production) {
    if (basename(file.path) === "sw.js" && file.code.split("\n").some((line) => line.length > 800)) continue;
    const tx = transactionCallbacks(file, context.config);
    const loops = file.loops;
    const maps = file.calls.filter((call) => /^(?:map|forEach|flatMap)$/.test(call.name) && call.args[0]);
    const effects = file.calls.filter((call) => call.name === "useEffect").flatMap((call) => call.args.slice(0, 1));
    for (const query of file.queries) {
      if (query.select && !query.bounded && !scopedSelect(query, context.schema.indexes)) {
        add(file, query.at, "unbounded_select", "List query has no visible row bound or scoped key predicate.", normalize(query.text).slice(0, 130));
      }
      const loop = loops.find((range) => nestedIn(range, query));
      const inline = maps.find((map) => nestedIn(map.args[0], query));
      const perItemTx = loop && tx.some((callback) => nestedIn(loop, callback) && nestedIn(callback, query));
      if (inline || loop && !perItemTx) {
        add(file, query.at, "query_in_loop", "Query runs inside a loop or collection callback.", normalize(query.text).slice(0, 130));
      }
    }
    for (const map of maps) {
      const callback = functionTarget(file, map.args[0].text.trim());
      if (!callback) continue;
      const query = callback.file.queries.find((entry) => nestedIn(callback.fn, entry)
        && !transactionCallbacks(callback.file, context.config).some((range) => nestedIn(range, entry)));
      if (query) add(file, map.at, "query_in_loop", `Collection callback ${callback.fn.name} runs a query per item.`, callback.fn.name,
        [item(callback.file.path, callback.file.line(query.at))]);
    }
    for (const call of file.calls) {
      const durable = durableObjectFetch(file, call);
      if ((!fetchCall(call) && !durable) || isDurableForward(file, call)) continue;
      const options = call.args[1]?.text ?? "";
      const optionsName = options.trim().match(/^[A-Za-z_$][\w$]*$/)?.[0];
      const carried = optionsName && /\bsignal\b/.test(initializer(localScope(file, call), optionsName));
      const supplied = /\bsignal\s*[:,}]|\bAbortSignal\.(?:timeout|any)\s*\(|\bRequest\s*\([^)]*\bsignal\s*:/s.test(atCall(file, call)) || carried;
      if (!supplied) add(file, call.at, "fetch_without_abort", "Fetch has no visible abort signal.", call.fn?.name ?? "");
      const effect = effects.find((arg) => nestedIn(arg, call));
      if (effect && !(/\bnew\s+AbortController\s*\(/.test(effect.text) && /\breturn\s+(?:\([^)]*\)|function[^\{]*)\s*(?:=>)?[\s\S]*?\.abort\s*\(/.test(effect.text))) {
        add(file, call.at, "effect_without_abort_cleanup", "Effect fetch has no visible AbortController cleanup.", call.fn?.name ?? "");
      }
    }
  }
}

function transactionCallbacks(file, config) {
  const callbacks = file.calls.flatMap((call) => {
    const opensTransaction = call.name === "execute" && chain(call).some((step) => step.name === "transaction");
    if (!opensTransaction && !config.transactionGuards.includes(call.name)) return [];
    return call.args.flatMap((arg) => {
      const owner = opensTransaction ? call.fn : undefined;
      if (/=>|\bfunction\b/.test(arg.text)) return [{ ...arg, owner }];
      const named = file.functions.find((fn) => fn.name && arg.text.trim() === fn.name);
      return named ? [{ ...named, owner }] : [];
    });
  });
  const explicit = new Map();
  for (const call of file.calls) {
    if (call.name !== "query") continue;
    const command = plain(call.args[0]?.text)?.trim();
    if (!command) continue;
    if (/^(?:BEGIN|START\s+TRANSACTION)\b/i.test(command)) explicit.set(call.path, call);
    const begin = explicit.get(call.path);
    if (begin && /^(?:COMMIT|END)\b/i.test(command) && begin.fn === call.fn) {
      callbacks.push({ start: begin.end, end: call.start, explicit: true, fn: begin.fn, owner: begin.fn });
      explicit.delete(call.path);
    }
  }
  return callbacks;
}

const storageMethods = /^(?:put|get|delete|head|list|createMultipartUpload|resumeMultipartUpload)$/;
const localCollections = "(?:Map|ReadonlyMap|WeakMap|Set|ReadonlySet|WeakSet|Headers|URLSearchParams)";
function storageCall(file, call, storageReceivers) {
  if (!storageMethods.test(call.name)) return false;
  const receiver = call.path.replaceAll("?.", ".").split(".").at(-2);
  if (!receiver || new RegExp(`^${localCollections}$`).test(receiver)) return false;
  const binding = new RegExp(`\\b${quote(receiver)}\\s*\\??\\s*(?::\\s*${localCollections}\\b|=\\s*new\\s+${localCollections}\\b)`);
  const declaration = new RegExp(`\\b(?:const|let|var)\\s+${binding.source}`);
  if (call.fn?.parameters.some((param) => binding.test(param)) || declaration.test(localScope(file, call))
    || call.fn && declaration.test(file.code.slice(0, call.fn.start))) return false;
  const names = receiver.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split("_");
  return storageReceivers.has(receiver.toLowerCase()) || names.some((name) => storageReceivers.has(name))
    || call.fn?.parameters.some((param) => new RegExp(`^${quote(receiver)}\\s*\\??:\\s*(?:R2Bucket|Bucket)\\b`).test(param));
}

function p16(context, add, { minWrites }) {
  const { config } = context;
  const storageReceivers = new Set(config.storageReceivers.map((name) => name.toLowerCase()));
  const nodes = new Map();
  const roots = new Map();
  const active = new Set();
  const incoming = new Map();
  const reported = new Set();
  for (const file of context.production) {
    const transactions = transactionCallbacks(file, config);
    const owners = new Set(transactions.map((range) => range.owner));
    const transactionTypes = ["Transaction", "Saving", "PortalDatabaseTransaction", "PortalRouteContext",
      ...[...file.code.matchAll(/\btype\s+(\w+)\s*=\s*Transaction\s*</g)].map((match) => match[1])];
    const transactionType = new RegExp(`^[\\w$]+\\s*\\??:\\s*(?:[\\w$]+\\.)*(?:${transactionTypes.map(quote).join("|")})\\b`);
    for (const fn of file.functions) {
      const holdsTransaction = fn.parameters.some((param) => transactionType.test(param));
      nodes.set(fn, { file, fn, holdsTransaction, opensTransaction: owners.has(fn), calls: [], writes: [], edges: [] });
    }
    const queryOwners = covering(file.functions, file.queries);
    for (const query of file.queries) {
      if (query.write && !transactions.some((range) => nestedIn(range, query))) nodes.get(queryOwners.get(query))?.writes.push(query);
    }
    const localCalls = [];
    for (const call of file.calls) {
      const node = nodes.get(call.fn);
      const inside = transactions.some((range) => (!range.explicit || range.fn === call.fn) && nestedIn(range, call));
      const target = callTarget(file, call);
      if (node) node.calls.push(call);
      if (inside) localCalls.push(call);
      if (target) {
        if (node) node.edges.push({ fn: target.fn, call, inside });
        if (!incoming.has(target.fn)) incoming.set(target.fn, []);
        incoming.get(target.fn).push({ node, inside });
        if (inside && !roots.has(target.fn)) roots.set(target.fn, [item(file.path, file.line(call.at))]);
      }
    }
    for (const call of localCalls) reportExternal(file, call, nodes.get(call.fn)?.calls ?? []);
  }
  function reportExternal(file, call, neighbors, related = []) {
    const multipart = /^(?:uploadPart|complete|abort)$/.test(call.name) && neighbors.some((entry) =>
      /^(?:create|resume)MultipartUpload$/.test(entry.name) && storageCall(file, entry, storageReceivers)
      && fetchBinding(file, entry).name === call.path.split(".").at(-2));
    const external = netCalls.test(call.name) || fetchCall(call) || /^(?:scan_verdict|scanVerdict)$/.test(call.name)
      || /\b(?:anthropic|openai|messages|responses)\.\w+$/.test(call.path) || sendEffect(call, config)
      || storageCall(file, call, storageReceivers) || multipart;
    if (!external || reported.has(call)) return;
    reported.add(call);
    add(file, call.at, "external_io_in_transaction", `External call ${call.path} runs with an active transaction.`, `${call.fn?.name ?? ""}:${call.path}`, related);
  }
  function propagate(chains) {
    for (const [fn, related] of chains) {
      const node = nodes.get(fn);
      if (!node || active.has(fn) || node.opensTransaction && !node.holdsTransaction) continue;
      active.add(fn);
      for (const edge of node.edges) {
        if (active.has(edge.fn) || chains.has(edge.fn)) continue;
        chains.set(edge.fn, [...related, item(node.file.path, node.file.line(edge.call.at))]);
      }
      for (const call of node.calls) reportExternal(node.file, call, node.calls, related);
    }
  }
  propagate(roots);
  for (const node of nodes.values()) {
    if (!node.holdsTransaction || active.has(node.fn)) continue;
    propagate(new Map([[node.fn, []]]));
  }
  function writesFrom(node, visited) {
    if (!node || node.holdsTransaction || visited.has(node.fn)) return [];
    if (node.fn.parameters.some((param) => /^(?:tx|trx|transaction)$/.test(parameterName(param) ?? ""))) return [];
    const next = new Set([...visited, node.fn]);
    const writes = node.writes.map((entry) => ({ file: node.file, at: entry.at }));
    for (const edge of node.edges) {
      if (edge.inside) continue;
      const writesInCallee = writesFrom(nodes.get(edge.fn), next);
      for (const write of writesInCallee) writes.push({ ...write, caller: edge.call.at });
      if (writes.length >= minWrites) break;
    }
    return writes;
  }
  for (const node of nodes.values()) {
    const callers = incoming.get(node.fn);
    if (callers?.length && callers.every(({ node: caller, inside }) => inside || caller && active.has(caller.fn))) continue;
    const writes = writesFrom(node, new Set());
    if (writes.length < minWrites) continue;
    add(node.file, writes[0].caller ?? writes[0].at, "writes_outside_transaction", `${writes.length} SQL writes run outside a visible transaction callback.`,
      node.fn.name || node.fn.params, writes.filter(({ file }) => file !== node.file).map(({ file, at }) => item(file.path, file.line(at))));
  }
}

function enclosingCall(file, call, predicate) {
  return file.calls.filter((outer) => outer !== call && predicate(outer) && outer.args.some((arg) => nestedIn(arg, call)))
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
}

function validationCall(call, config) {
  const receiver = call.path.split(".").at(-2);
  if (/^(?:Date|JSON|URL|Number)$/.test(receiver ?? "") && call.name === "parse") return false;
  return config.validationGuards.includes(call.name) || /^(?:is|parse|validate)[A-Z]\w*$/.test(call.name)
    || /^(?:test|includes|has)$/.test(call.name) && Boolean(receiver);
}

function p17(context, add) {
  for (const file of context.production) {
    const validators = file.calls.filter((call) => validationCall(call, context.config));
    for (const call of file.calls) {
      if (!/^(?:\w+\.)?(?:req|request)\.(?:json|query|param|parseBody|formData|header)$/.test(call.path)) continue;
      const { name, before } = fetchBinding(file, call);
      const assignment = before.match(/\b(?:const|let)\s+\{([^{}]+)\}\s*=\s*(?:await\s+)?$/);
      const destructured = assignment?.[1].split(",").map((entry) => entry.trim().split(/\s*:\s*/).at(-1)?.match(/^(\w+)/)?.[1]).filter(Boolean) ?? [];
      const converted = before.match(/\b(?:const|let)\s+([\w$]+)\s*=\s*(?:Number|String|parseInt|parseFloat)\s*\(\s*$/)?.[1];
      const bindings = name || converted ? [name ?? converted] : destructured;
      const end = call.fn?.bodyEnd ?? file.code.length;
      const unknown = /\bconst\s+\w+\s*:\s*unknown\s*=\s*(?:await\s+)?$/.test(before);
      if (unknown) continue;
      const directGuard = validators.some((validator) => validator.args.some((arg) => nestedIn(arg, call)));
      if (directGuard) continue;
      const narrowed = (binding) => validators.some((validator) => validator.start >= call.end && validator.end <= end
        && validator.args.some((arg) => new RegExp(`^\\s*${quote(binding)}(?:[.\\[]|\\s*$)`).test(arg.text)))
        || new RegExp(`\\btypeof\\s+${quote(binding)}\\s*[!=]`).test(file.code.slice(call.end, end));
      if (bindings.length && bindings.every(narrowed)) continue;
      const write = file.queries.find((query) => query.write && query.at < end
        && (nestedIn(query, call) || query.start > call.end && bindings.length && wordList(bindings).test(query.text)));
      if (/^(?:param|header)$/.test(call.name)) {
        if (!write) continue;
        const shapeValidator = validators.some((validator) => validator.fn === call.fn && validator.start < write.start
          && /^(?:safeParse|parse|validatePortalWrite|validate[A-Z]\w*)$/.test(validator.name));
        if (shapeValidator && call.name === "param") continue;
      }
      add(file, call.at, "unvalidated_request", `Request input from ${call.path} has no visible validation.`, `${call.fn?.name ?? ""}:${call.path}:${bindings.join(",")}`);
    }
    for (const match of file.code.matchAll(/(?:\bJSON\.parse\s*\([^;\n]*?\)|\b(?:await\s+)?[\w$.]+\.json\s*\([^;\n]*?\))\s*\)*\s+as\s+(?:(?:unknown\s*\)*\s+as\s+)?)(?!unknown\b|const\b)([\w$.<{[\]]+)/g)) {
      add(file, match.index, "unchecked_json_cast", "Parsed JSON is cast directly to a type.", normalize(match[0]));
    }
  }
}

const htmlEscaper = /^(?:esc|escapeHtml|escapeAttr|encodeURIComponent|Number|Boolean|safeUrl|safeHref|safeHttpUrl|sanitizeUrl|allowHttpUrl|safeExternalUrl)$/i;

function htmlSafety(file, expr, depth = 0, argumentsByName = new Map()) {
  if (depth >= 10) return "dynamic";
  const expression = expr.trim();
  if (!expression) return "dynamic";
  if (plain(expression) !== undefined || /^-?\d+(?:\.\d+)?$/.test(expression)) return "static";
  if (/\.length$/.test(expression) && !/[+;?]/.test(expression)) return "escaped";
  if (/^[\w$.]+\s*(?:===?|!==?|[<>]=?)\s*(?:[\w$.]+|["'][^"']*["'])$/.test(expression)) return "escaped";
  if (identifier.test(expression)) {
    const passed = argumentsByName.get(expression);
    if (passed) return htmlSafety(file, passed.text, depth + 1, passed.bindings);
    if (file.constStrings.has(expression)) return "static";
    const declaration = new RegExp("\\bconst\\s+" + quote(expression) + "\\s*(?::[^=;\\n]+)?=", "g");
    if ([...file.code.matchAll(declaration)].length === 1) return htmlSafety(file, initializer(file.code, expression), depth + 1, argumentsByName);
  }
  const { tokens } = tokenize(expression);
  const first = tokens[0];
  if (!first) return "dynamic";
  const check = (part) => htmlSafety(file, part, depth + 1, argumentsByName);
  const combine = (kinds) => kinds.includes("dynamic") ? "dynamic" : kinds.includes("escaped") ? "escaped" : "static";
  if (first.end === expression.length && first.expressions) {
    const parts = first.expressions.map(({ text, start }) => {
      const prefix = expression.slice(0, start - 2);
      const url = prefix.match(/\b(?:href|src|action|formaction|xlink:href)\s*=\s*(?:"([^"]*)|'([^']*)|([^\s"'<>]*))$/i);
      const urlPrefix = url && (url[1] ?? url[2] ?? url[3]);
      const fixedScheme = urlPrefix && /^(?:https?:\/\/|\/(?!\/)[^/]|#)/i.test(urlPrefix);
      if (url && !fixedScheme && !/^(?:safeUrl|safeHref|safeHttpUrl|sanitizeUrl|allowHttpUrl|safeExternalUrl)\s*\(/i.test(text)) {
        const value = plain(text);
        if (!value || !/^(?:https?:\/\/|\/(?!\/)|#)/i.test(value)) return "dynamic";
      }
      return check(text);
    });
    return combine(parts);
  }
  if (first.value === "(" && first.pair === tokens.length - 1) return check(expression.slice(first.end, tokens.at(-1).start));
  const top = [];
  for (let i = 0; i < tokens.length; i++) {
    top.push(tokens[i]);
    if (tokens[i].pair > i) i = tokens[i].pair;
  }
  const ternary = top.findIndex(({ value }) => value === "?");
  if (ternary >= 0) {
    let depth = 0;
    for (const token of top.slice(ternary + 1)) {
      if (token.value === "?") depth++;
      if (token.value === ":" && depth-- === 0) return combine([check(expression.slice(top[ternary].end, token.start)), check(expression.slice(token.end))]);
    }
  }
  const logical = top.find(({ value }) => ["||", "&&", "??"].includes(value));
  if (logical) return combine([check(expression.slice(0, logical.start)), check(expression.slice(logical.end))]);
  const plus = top.find(({ value }) => value === "+");
  if (plus) return combine([check(expression.slice(0, plus.start)), check(expression.slice(plus.end))]);
  const calls = scanCalls(tokens);
  const call = calls.find((entry) => entry.start === 0 && entry.end === expression.length);
  if (call && !call.previous && htmlEscaper.test(call.path)) return "escaped";
  if (call && call.path === call.name) {
    const fn = file.namedFunctions.get(call.name);
    const passed = new Map(argumentsByName);
    for (const [index, param] of (fn?.parameters ?? []).entries()) {
      const name = parameterName(param);
      const arg = call.args[index];
      if (name && arg) passed.set(name, { text: expression.slice(arg.start, arg.end), bindings: argumentsByName });
    }
    const returned = fn && (fn.returns.length ? fn.returns : [returnExpression(fn) ?? ""]);
    if (returned?.every((part) => htmlSafety(file, part, depth + 1, passed) !== "dynamic")) return "static";
  }
  if (call?.name === "join" && call.previous && /^(?:map|flatMap)$/.test(call.previous.name)) {
    const callback = call.previous.args[0] && expression.slice(call.previous.args[0].start, call.previous.args[0].end);
    const body = callback?.match(/=>\s*([\s\S]+)$/)?.[1];
    if (body && check(body) !== "dynamic") return "escaped";
    const block = body?.match(/^\{[\s\S]*?\breturn\s+([\s\S]+?)\s*;?\s*\}$/)?.[1];
    if (block && check(block) !== "dynamic" && !/\breturn\b/.test(body.slice(1, body.indexOf(block)))) return "escaped";
    if (htmlEscaper.test(callback?.trim() ?? "")) return "escaped";
    const fn = file.namedFunctions.get(callback?.trim());
    if (fn && check(returnExpression(fn) ?? "") !== "dynamic") return "escaped";
  }
  return "dynamic";
}

function htmlAssignment(file, opIndex) {
  const start = file.tokens[opIndex + 1]?.start;
  if (start === undefined) return "";
  let end = file.code.length;
  for (let index = opIndex + 1; index < file.tokens.length; index++) {
    const token = file.tokens[index];
    if ([";", ")", "]", "}"].includes(token.value) ||
      index > opIndex + 1 && /\n/.test(file.code.slice(file.tokens[index - 1].end, token.start)) && !["+", "."].includes(token.value)) {
      end = token.start;
      break;
    }
    if (token.pair > index) index = token.pair;
  }
  return file.code.slice(start, end);
}

function serverHtmlTemplates(file, add) {
  const markup = /<!doctype\s+html\b|<\/[a-z][\w-]*\s*>|<(?:html|head|body|img|input|link|meta|br|hr)\b[^>]*>/i;
  const honoTags = new Set();
  const rawNames = new Set();
  for (const [local, binding] of file.bindingSources) {
    if (binding.specifier !== "hono/html") continue;
    if (binding.name === "html") honoTags.add(local);
    if (binding.name === "raw") rawNames.add(local);
  }
  const responses = file.calls.filter((call) => call.name === "html" && call.path.endsWith(".html")
    || isConstructor(call, "Response") && call.args.slice(1).some((arg) => /["']text\/html\b/i.test(arg.text))).map((call) => call.args[0]).filter(Boolean);
  const names = new Set(responses.map((arg) => arg.text.trim()).filter((value) => identifier.test(value)));
  const rawCall = new RegExp(`^\\s*(?:${[...rawNames].map(quote).join("|") || "(?!)"})\\s*\\(([\\s\\S]*)\\)$`);
  for (const [i, token] of file.tokens.entries()) {
    if (!token.expressions?.length) continue;
    const autoEscape = honoTags.has(file.tokens[i - 1]?.value) && file.tokens[i - 2]?.value !== ".";
    const binding = file.tokens[i - 1]?.value === "=" ? file.tokens[i - 2]?.value : undefined;
    if (!names.has(binding) && !responses.some((arg) => nestedIn(arg, token))) {
      let cursor = token.start + 1;
      const staticParts = token.expressions.map(({ start, end }) => {
        const part = file.source.slice(cursor, start - 2);
        cursor = end + 1;
        return part;
      });
      if (!staticParts.concat(file.source.slice(cursor, token.end - 1)).some((part) => markup.test(part))) continue;
    }
    const unsafe = autoEscape ? token.expressions.some(({ text }) => {
      const raw = text.match(rawCall);
      return raw && htmlSafety(file, raw[1]) === "dynamic";
    }) : htmlSafety(file, token.value) === "dynamic";
    if (unsafe) add(file, token.start, "unsafe_server_html", "Server HTML template interpolates a value without visible escaping.", hash(token.value));
  }
}

function p18(context, add) {
  const syntheticPhone = context.config.syntheticPhones.map((pattern) => new RegExp(pattern));
  const allowedEmails = new Set(context.config.allowedFixtureEmails.map((email) => email.toLowerCase()));
  function reportSink(file, at, name, expression) {
    const kind = htmlSafety(file, expression);
    if (kind === "static") return;
    if (kind === "escaped") add(file, at, "escaped_dom_sink", `Client uses ${name} with escaped interpolations.`, name, [], undefined, "P2");
    else add(file, at, "unsafe_dom_sink", `Client uses ${name} with dynamic HTML or an unchecked URL.`, name);
  }
  for (const file of context.files.values()) {
    if (matches(file.path, context.config.clientPaths) && !file.test && !file.fixture && (file.js || /\.html?$/.test(file.path))) {
      if (file.js) {
        for (const [i, token] of file.tokens.entries()) {
          const prev = file.tokens[i - 1]?.value;
          const next = file.tokens[i + 1]?.value;
          const rhs = file.tokens[i + 2];
          const property = /^\[?['"]?(?:innerHTML|outerHTML|srcdoc)['"]?$/.test(token.value);
          const sink = property && (prev === "." || prev === "?.") && ["=", "+="].includes(next);
          const bracketSink = property && prev === "[" && next === "]" && ["=", "+="].includes(rhs?.value);
          const jsx = token.value === "dangerouslySetInnerHTML" && (next === "=" || next === ":");
          const url = /^["'`]\s*javascript\s*:/i.test(token.value);
          if (sink || bracketSink) {
            const opIndex = sink ? i + 1 : i + 2;
            reportSink(file, token.start, plain(token.value) ?? token.value, htmlAssignment(file, opIndex));
          } else if (jsx || url) {
            add(file, token.start, "unsafe_dom_sink", `Client uses ${url ? "a javascript: URL" : (plain(token.value) ?? token.value)}.`, url ? "javascript:" : token.value);
          }
        }
        for (const call of file.calls) {
          const html = call.name === "insertAdjacentHTML" ? call.args[1]
            : /^(?:document\.write(?:ln)?)$/.test(call.path) || call.name === "createContextualFragment" || call.name === "html" && call.previous?.name === "$"
              ? call.args[0] : undefined;
          if (html) reportSink(file, call.at, call.name, html.text);
        }
      } else {
        for (const match of file.code.matchAll(/\b(?:href|src)\s*=\s*(?:["']\s*)?javascript\s*:/gi)) add(file, match.index, "unsafe_dom_sink", "Client markup uses a javascript: URL.", "javascript:");
      }
    }
    if (file.js && !file.test && !file.fixture) {
      if (matches(file.path, context.config.serverPaths)) serverHtmlTemplates(file, add);
      for (const call of file.calls) {
        const arg = call.args[0]?.text.trim();
        if (!arg) continue;
        const { tokens } = tokenize(arg);
        const dynamic = tokens.some((token) => token.expressions?.length || token.value === "+");
        const constant = tokens.length === 1 && (plain(arg) !== undefined || file.constStrings.has(arg));
        if (call.path === "sql.raw" && !constant) {
          add(file, call.at, "dynamic_raw_sql", "sql.raw receives a dynamic SQL expression.", call.fn?.name ?? "");
        }
        if (/^(?:query|execute|unsafe)$/.test(call.name) && dynamic
          && /^[\x60"']\s*(?:select|insert|update|delete|with|alter|create|drop)\b/i.test(arg)) {
          const staticParts = tokens.every((token) => plain(token.value) !== undefined || token.value === "+");
          if (!staticParts) add(file, call.at, "string_built_sql", "SQL execution receives a string assembled with dynamic values.", call.fn?.name ?? "");
        }
      }
    }
    for (const match of file.source.matchAll(/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|postgres(?:ql)?:\/\/[^:\s"'<>]+:[^@\s"'<>]+@[\w.-]+|\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{24,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,}|xox[baprs]-[0-9]{8,}-[A-Za-z0-9-]{8,}|npg_[A-Za-z0-9]{12,}|re_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9]{24,})\b/g)) {
      const value = match[0];
      if (/^postgres(?:ql)?:\/\/[^@]+@(?:localhost|127\.0\.0\.1)(?::|\/|$)/i.test(value) && !/:npg_/.test(value)) continue;
      if (/(?:EXAMPLE|fake|dummy|placeholder|redact|YOUR_|\bxxxx|:\w*password@|:\w*pass@|\$\{|<[^>]+>)/i.test(value) || file.source.slice(match.index - 1, match.index) === "\\") continue;
      add(file, match.index, "credential_literal", "Source contains a private key header or credential-shaped literal.", hash(value));
    }
    if (!file.test && !file.fixture) continue;
    const literals = file.js ? file.tokens.filter(({ value }) => /^["'`]/.test(value)) : [{ value: file.source, start: 0 }];
    for (const token of literals) {
      for (const match of token.value.matchAll(/\b([\w.+-]+)@([\w-]+(?:\.[\w-]+)+)\b/g)) {
        const domain = match[2].toLowerCase();
        const end = match.index + match[0].length;
        if (/\.tes$/.test(domain) || !/[a-z]{2,}$/i.test(domain) || /\.(?:pdf|html?|json|png|csv|mjs|tsx?)$/i.test(domain)
          || /[:/]/.test(token.value[end] ?? "") || token.value.slice(0, match.index).endsWith("://")) continue;
        const synthetic = context.config.syntheticEmails.some((host) => domain === host || domain.endsWith(`.${host}`))
          || /(?:^|[.-])(?:test|example|fixture|sample|demo|fake|synthetic)(?:[.-]|$)/i.test(domain) || /^(?:fake|test|synthetic|fixture)[+_.-]/i.test(match[1]);
        const email = match[0].toLowerCase();
        if (!synthetic && !allowedEmails.has(email)) add(file, token.start + match.index, "fixture_email", "Test or fixture contains a non-reserved email domain.", hash(email));
      }
      for (const match of token.value.matchAll(/(?<![\w.-])(?:\+1[ -.()]*)?(?:\([2-9]\d{2}\)[ .-]*|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?![\w.-])|(?<=["'`])\+1[2-9]\d{2}[2-9]\d{6}(?=["'`])/g)) {
        const digits = match[0].replace(/\D/g, "");
        if (syntheticPhone.some((pattern) => pattern.test(digits))) continue;
        add(file, token.start + match.index, "fixture_phone", "Test or fixture contains a non-reserved phone number.", hash(digits));
      }
    }
  }
}

const moneyName = /(?:money|currency|commission|dollar|price|rent|fees?|amount)/i;
const safeMoney = /(?:cents|minorUnits|(?:^|_)bps|rate|[pP]ercent|(?:[Ff]ee|[Pp]rice|[Aa]mount)(?:Type|Label|Input|Kind|Ref|Field|Key|[-_](?:type|label|input|kind|ref|field|key))|Decimal|BigInt)/i;
function monetary(value) {
  return moneyName.test(value) && !safeMoney.test(value) && !/(?:reference|current|parents?|different|occurrence|concurrent|apparent|transparent|^freeRentMonths$|^feed\w*)/i.test(value);
}

const calendarLiteral = /^\d{4}-\d{2}-\d{2}$/;
const identifier = /^[A-Za-z_$][\w$]*$/;

function bareDateArgument(file, call) {
  const value = call.args[0]?.text.trim() ?? "";
  if (calendarLiteral.test(plain(value) ?? "")) return true;
  if (/^(?:[\w$]+\.)+[\w$]*(?:_on|_date|Date|On)$/.test(value) || /^(?:[\w$]+\.)+date$/.test(value)) return true;
  if (!identifier.test(value)) return false;

  const enclosing = file.functions.filter((fn) => nestedIn(fn, call));
  const scopeAt = (start) => file.functions.reduce((inner, fn) =>
    fn.start <= start && start < fn.end && (!inner || fn.start >= inner.start && fn.end <= inner.end) ? fn : inner, undefined);
  const visible = (fn) => !fn || enclosing.includes(fn);
  const paramName = new RegExp(`^${quote(value)}\\s*(?:[?:=]|$)`);
  const parameter = enclosing.filter((fn) => fn.parameters.some((param) => paramName.test(param)))
    .reduce((start, fn) => Math.max(start, fn.start), 0);
  const assignment = new RegExp(`(?<![\\w$.])${quote(value)}\\s*(?::[^=;\\n]+)?=\\s*(?!=|>)`, "g");
  let since = parameter;
  for (const match of file.code.slice(parameter, call.start).matchAll(assignment)) {
    const start = parameter + match.index;
    const token = file.tokens[atOffset(file.tokens, start)];
    if (token?.start !== start || !visible(scopeAt(start))) continue;
    const rhs = start + match[0].length;
    since = rhs;
  }
  if (since === parameter && /(?:Date|On|_date|_on)$/.test(value)) {
    const declaration = enclosing.flatMap((fn) => fn.parameters).find((param) => paramName.test(param));
    if (declaration && !/:\s*(?:number|Date)\b/.test(declaration)) return true;
  }
  if (since > parameter) {
    const rhs = file.code.slice(since, call.start);
    const literal = file.tokens[atOffset(file.tokens, since)];
    const boundary = /^(?:[ \t]*(?:[;,)}]|\r?\n(?!\s*[+.?])))|^\s*$/;
    if (literal?.start === since && calendarLiteral.test(plain(literal.value) ?? "") && boundary.test(file.code.slice(literal.end, call.start))) return true;
    const slice = rhs.match(/^(?:[^;\n]+\.toISOString\(\)|[\w$.]*(?:iso(?:Timestamp|Date|String)?|timestamp)[\w$]*|["']\d{4}-\d{2}-\d{2}T[^"']+["'])\s*\.slice\(\s*0\s*,\s*10\s*\)/i);
    if (slice && boundary.test(rhs.slice(slice[0].length))) return true;
  }

  const calendarRegex = file.regexLiterals.filter(({ start, end }) =>
    /^\/\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$\/[dgimsuvy]*$/.test(file.code.slice(start, end).replaceAll("[0-9]", "\\d")));
  const directTest = new RegExp(`^\\s*\\.test\\(\\s*${quote(value)}\\s*\\)`);
  if (calendarRegex.some(({ start, end }) => start >= since && end < call.start && visible(scopeAt(start))
    && directTest.test(file.code.slice(end, call.start)))) return true;
  const regexNames = new Set(calendarRegex.filter(({ start }) => start < call.start && visible(scopeAt(start)))
    .map(({ start }) => file.code.slice(Math.max(0, start - 120), start).match(/\bconst\s+([\w$]+)\s*=\s*$/)?.[1]));
  for (const guard of file.calls) {
    if (guard.start < since || guard.end > call.start || !visible(guard.fn) || guard.args[0]?.text.trim() !== value) continue;
    if (/^(?:is|parse|validate)CalendarDate$/.test(guard.name)) return true;
    const receiver = guard.path.split(".").at(-2);
    if (guard.name === "test" && receiver && regexNames.has(receiver)) return true;
    if (!receiver || !/^(?:safeParse|parse)$/.test(guard.name)) continue;
    const schema = new RegExp(`\\bconst\\s+${quote(receiver)}\\s*=\\s*z\\s*\\.\\s*(?:iso|string\\(\\))\\s*\\.\\s*date\\s*\\(`, "g");
    if ([...file.code.slice(0, guard.start).matchAll(schema)].some(({ index }) => visible(scopeAt(index)))) return true;
  }
  return false;
}

const utcTimeZone = /\btimeZone\s*:\s*["']UTC["']/;
function localDateMethod(call) {
  return /^(?:getDate|getDay|getMonth|getFullYear)$/.test(call.name)
    || /^toLocale(?:Date|Time)?String$/.test(call.name) && !utcTimeZone.test(call.args[1]?.text ?? "");
}

function localDateFormatter(file, formatter) {
  if (formatter.previous?.path === "Intl.DateTimeFormat") return !utcTimeZone.test(formatter.previous.args[1]?.text ?? "");
  const receiver = formatter.path.split(".").at(-2);
  if (!receiver) return false;
  const map = enclosingCall(file, formatter, (outer) => outer.name === "map" && outer.path.split(".").length === 2);
  const collection = map && parameterName(formatter.fn?.parameters[0] ?? "") === receiver ? map.path.split(".")[0] : undefined;
  const declaration = initializer(file.code.slice(0, formatter.start), collection ?? receiver);
  const constructors = scanCalls(tokenize(declaration).tokens).filter((call) => call.path === "Intl.DateTimeFormat");
  return constructors.some((call) => !utcTimeZone.test(declaration.slice(call.args[1]?.start ?? call.end, call.args[1]?.end ?? call.end)));
}

function localDateUse(file, call) {
  if (call.next && localDateMethod(call.next)) return true;
  const formatter = enclosingCall(file, call, (outer) => outer.name === "format");
  if (formatter && localDateFormatter(file, formatter)) return true;
  const { name } = fetchBinding(file, { start: call.tokens[call.root - 1].start });
  if (!name) return false;
  return file.calls.some((use) => use.start >= call.end && use.fn === call.fn
    && (use.path === `${name}.${use.name}` && localDateMethod(use)
      || use.name === "format" && use.args[0]?.text.trim() === name && localDateFormatter(file, use)));
}

function roundedCents(file) {
  const offsets = new Set();
  for (const call of file.calls) {
    if (call.path !== "Math.round" || call.args.length !== 1) continue;
    const arg = call.args[0];
    const { tokens } = tokenize(arg.text);
    if (!/^(?:Number|parseFloat)$/.test(tokens[0]?.value ?? "") || tokens[1]?.value !== "(" || tokens[1].pair !== tokens.length - 3
      || tokens.at(-2)?.value !== "*" || tokens.at(-1)?.value !== "100") continue;
    offsets.add(arg.start + tokens[0].start);
    offsets.add(arg.start + tokens.at(-2).start);
  }
  return offsets;
}

function p19(context, add) {
  for (const file of context.production) {
    for (const call of file.calls) {
      const dateConstructor = isConstructor(call, "Date");
      if (dateConstructor || call.path === "Date.parse") {
        const value = call.args[0]?.text.trim() ?? "";
        const localMidnight = /\+\s*["']T00:00(?::00(?:\.\d+)?)?["']\s*$/.test(value)
          || /\}T00:00(?::00(?:\.\d+)?)?\x60$/.test(value) || /^\d{4}-\d{2}-\d{2}T00:00(?::00(?:\.\d+)?)?$/.test(plain(value) ?? "");
        if (localMidnight || dateConstructor && call.args.length === 1 && bareDateArgument(file, call) && localDateUse(file, call)) {
          add(file, call.at, "bare_calendar_date", "A calendar date is interpreted in the local time zone.", call.fn?.name ?? "");
        }
      }
      if (call.name === "toFixed" && monetary(call.path.split(".").at(-2) ?? "")) {
        add(file, call.at, "float_money", "Monetary value is rounded with floating-point toFixed.", call.path);
      }
    }
    const cents = roundedCents(file);
    if (file.parser === "oxc-parser") {
      for (const { start, names, operator } of file.moneyArithmetic) {
        if (cents.has(start) && operator === "*") continue;
        add(file, start, "float_money", "Money identifier participates in floating-point arithmetic.", `${names.join(",")}:${operator}`);
      }
    } else {
      for (const [i, token] of file.tokens.entries()) {
        if (!/^[-+*/]=?$/.test(token.value) || cents.has(token.start)) continue;
        const previous = file.tokens[i - 1];
        const conversion = previous?.value === ")" && previous.pair >= 0 && /^(?:Number|parseFloat)$/.test(file.tokens[previous.pair - 1]?.value ?? "");
        const operands = [conversion ? file.tokens[i - 2]?.value ?? "" : previous?.value ?? "", file.tokens[i + 1]?.value ?? ""];
        if (operands.every((value) => /^[\w$.]+$/.test(value)) && operands.some(monetary)) {
          add(file, token.start, "float_money", "Money identifier participates in floating-point arithmetic.", `${operands.join(",")}:${token.value}`);
        }
      }
    }
  }
}

function hardenedChromium(file, bindingName) {
  const binding = file.importBindings.get(bindingName);
  if (!binding || binding.name !== "chromium") return false;
  return /\b(?:const|let|var)\s+chromium\b/.test(binding.file.code)
    && binding.file.calls.some((call) => call.name === "launch" && /\bCHROMIUM_SAFETY_ARGS\b/.test(atCall(binding.file, call)));
}

function p20(context, add, { minPort }) {
  for (const file of context.tests) {
    const frozen = /\b(?:useFakeTimers|setSystemTime|mock\.timers|clock\.install|freezeTime|mockDate)\b|Date\.now\s*=/.test(file.code);
    const promiseExecutors = file.calls.filter((call) => isConstructor(call, "Promise"));
    const assertions = file.calls.filter((call) => /^(?:expect|assert(?:\.\w+)?|(?:assert|expect)[A-Z]\w*)$/.test(call.path));
    for (const call of file.calls) {
      const binding = file.bindingSources.get(call.name);
      const promiseTimer = binding?.name === "setTimeout" && /^(?:node:)?timers\/promises$/.test(binding.specifier);
      const helper = binding && /^(?:sleep|delay|wait)$/.test(binding.name);
      const helperTarget = helper && functionTarget(file, call.name);
      const helperTimer = helper && (!helperTarget || scopedCalls(helperTarget.file, helperTarget.fn).some((entry) => isDelay(helperTarget.file, entry)));
      const rawTimer = call.name === "setTimeout" && !promiseTimer;
      const callback = rawTimer ? call.args[0]?.text ?? "" : "";
      const delay = (rawTimer ? call.args[1] : call.args[0])?.text ?? "";
      const deadline = /\b(?:reject|abort)\s*\(/.test(callback) && !/\b(?:resolve|done)\s*\(/.test(callback);
      if (!frozen && !deadline && numericValue(delay, localScope(file, call)) !== 0 && (promiseTimer || helperTimer || call.name === "waitForTimeout"
        || rawTimer && (/\b(?:sleep|delay|resolve|res|done)\b/.test(callback) || promiseExecutors.some((executor) => nestedIn(executor, call))))) {
        add(file, call.at, "wall_clock_sleep", "Test waits for wall-clock time with a raw timeout.", call.path);
      }
      if (call.path === "Math.random") add(file, call.at, "unseeded_randomness", "Test uses Math.random without a seeded generator.", call.fn?.name ?? "");
      const readsTime = /^(?:Date|performance)\.now$/.test(call.path) || isConstructor(call, "Date") && !call.args.length;
      if (readsTime && !frozen) {
        const assignment = fetchBinding(file, call).name;
        const used = assertions.some((entry) => nestedIn(entry, call) || assignment && entry.start > call.end
          && entry.end <= (call.fn?.end ?? file.code.length) && entry.args.some((arg) => wordList([assignment]).test(arg.text)));
        if (used) add(file, call.at, "unfrozen_time_assertion", "Test asserts against unfrozen wall-clock time.", assignment ?? call.path);
      }
      if (/^(?:chromium|playwright\.chromium)\.launch$/.test(call.path) && !/\bCHROMIUM_SAFETY_ARGS\b/.test(atCall(file, call))
        && !hardenedChromium(file, call.path.split(".")[0])) {
        add(file, call.at, "chromium_without_safety_args", "Chromium launch omits CHROMIUM_SAFETY_ARGS.", call.path);
      }
    }
    const used = new Set();
    for (const call of file.calls) {
      if (!/^(?:goto|listen|serve|connect|fetch|navigate)$/.test(call.name)) continue;
      for (const arg of call.args) {
        const text = arg.text.trim();
        const value = identifier.test(text) ? file.constStrings.get(text) ?? initializer(file.code.slice(0, call.start), text) : text;
        const port = value.match(/\b(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})\b/)?.[1]
          ?? (call.name === "listen" ? value.match(/^\d{2,5}$/)?.[0] : undefined)
          ?? (/^(?:listen|serve)$/.test(call.name) ? value.match(/\bport\s*:\s*(\d{2,5})\b/)?.[1] : undefined);
        if (!port || Number(port) < minPort || Number(port) > 65535 || used.has(port)) continue;
        used.add(port);
        add(file, call.at, "fixed_localhost_port", "Test navigates to or binds a fixed localhost port.", port);
      }
    }
  }
}

function sendGuarded(file, call, config) {
  if (/\bidempotency[-_]?key["']?\s*:/i.test(atCall(file, call))) return true;
  const before = file.code.slice(call.fn?.bodyStart ?? 0, call.start);
  if (claimGuard(before) || hasCalls(before, config.sendGuards) || hasCalls(before, config.saveGuards.filter((name) => /Save/.test(name)))) return true;
  const loop = before.match(/\bfor\s*\(\s*const\s+\w+\s+of\s+(\w+)\s*\)[^{]*$/);
  const claimedRows = loop && initializer(before, loop[1]);
  if (claimedRows && /\bon\s+conflict\s+do\s+nothing\s+returning\b[\s\S]*?\b(?:join|from)\s+claimed\b/i.test(claimedRows)) return true;
  if (/\bon\s+conflict\s+do\s+nothing\s+returning\b[\s\S]*?\b(?:join|from)\s+claimed\b/i.test(before)
    && /\bif\s*\(\s*!\s*\w+\s*\)\s*(?:return|throw)\b/.test(before)) return true;
  return false;
}

function aiEndpoint(file, call) {
  const expression = call.args[0]?.text.trim() ?? "";
  const url = plain(expression) ?? file.constStrings.get(expression) ?? expression;
  return /https?:\/\/api\.(?:anthropic|openai)\.com\/v1\/(?:messages|chat\/completions|responses)(?:["'\x60?/#]|$)/i.test(url);
}

function aiAliases(file, call) {
  const result = fetchBinding(file, call).name;
  if (!result) return new Set();
  const derived = new Set([result]);
  const remaining = file.code.slice(call.end, call.fn?.bodyEnd ?? file.code.length);
  for (const match of remaining.matchAll(/\b(?:const|let)\s+(\w+)\s*(?::[^=;\n]+)?\s*=\s*([^;\n]+)/g)) {
    const rhs = match[2];
    if (!wordList([...derived]).test(rhs)) continue;
    if (/\b(?!JSON\b|Date\b)[\w$.]+\.(?:parse|safeParse|parseAsync|safeParseAsync)\s*\(/.test(rhs)) continue;
    derived.add(match[1]);
  }
  return derived;
}

function p21(context, add) {
  const { config } = context;
  for (const file of context.production) {
    const ai = [];
    for (const call of file.calls) {
      const text = atCall(file, call);
      const provider = /(?:^|\.)(?:(?:messages|responses|completions)\.create|AI\.run)$/.test(call.path)
        || /^(?:generateText|streamText|generateObject)$/.test(call.name);
      if (provider || fetchCall(call) && aiEndpoint(file, call)) {
        ai.push(call);
        const receiver = call.path.split(".")[0];
        const client = initializer(file.code.slice(0, call.start), receiver);
        const configured = /\b(?:timeout|abortSignal|signal)\s*[:,}]|\bAbortSignal\.timeout\s*\(/.test(text)
          || provider && /\bnew\s+(?:Anthropic|OpenAI)\s*\(\s*\{[^}]*\btimeout\s*:/s.test(client);
        const capped = /\b(?:max_tokens|maxTokens|maxOutputTokens|max_completion_tokens|max_output_tokens)\s*[:,}]/.test(text);
        if (!capped || !configured) add(file, call.at, "unbounded_llm_call", `LLM call lacks a visible ${[!capped && "token limit", !configured && "timeout"].filter(Boolean).join(" and ")}.`, `${call.fn?.name ?? ""}:${call.path}`);
      }
      if (!sendEffect(call, config)) continue;
      const callers = call.fn?.name && file.calls.filter((entry) => entry.fn !== call.fn && callTarget(file, entry)?.fn === call.fn);
      const guardedCallers = callers?.length ? callers.filter((entry) => sendGuarded(file, entry, config)) : [];
      const guardedHelper = callers?.length && guardedCallers.length === callers.length;
      const sessionLink = /^(?:sendSignInLink|sendPortalSignIn|sendSignInMail)$/.test(call.fn?.name ?? "") && /(?:sign[- ]?in|single[- ]use)/i.test(localScope(file, call));
      if (!sessionLink && !guardedHelper && !sendGuarded(file, call, config)) {
        const sites = guardedCallers.length ? callers.filter((entry) => !guardedCallers.includes(entry)) : [call];
        for (const site of sites) add(file, site.at, "unguarded_send", "External email or webhook send has no visible idempotency guard.",
          `${site.fn?.name ?? ""}:${call.path}`, site === call ? [] : [item(file.path, file.line(call.at))]);
      }
    }
    for (const call of ai) {
      const derived = aiAliases(file, call);
      const writes = file.queries.filter((query) => query.write && query.start > call.end && query.end <= (call.fn?.bodyEnd ?? file.code.length));
      for (const write of writes) {
        const values = write.steps?.filter((step) => /^(?:values|set|doUpdateSet)$/.test(step.name)).flatMap((step) => step.args.map((arg) => arg.text)) ?? [write.text];
        const usesResult = derived.size && values.some((value) => tokenize(value).tokens.some((token) => derived.has(token.value)));
        const structured = /\b(?:output|schema|response_format)\s*:\s*(?:\w+Schema|Output\.)/.test(atCall(file, call));
        if (usesResult && !structured) add(file, write.at, "unvalidated_ai_write", "A SQL write consumes model output without visible schema validation.", call.fn?.name ?? "");
      }
    }
    const handlers = file.functions.filter((fn) => /^(?:email|inboundEmail)$/i.test(fn.name) || fn.parameters.some((param) => /:\s*ForwardableEmailMessage\b/.test(param)));
    for (const route of context.registrations) {
      if (route.file !== file || !route.mountedAs.some(({ route: path }) => /\/webhooks?(?:[/-]|$)/i.test(path))) continue;
      const handler = route.args.at(-1);
      const target = functionTarget(file, handler?.text.trim());
      if (target?.file === file) handlers.push(target.fn);
      else if (handler) handlers.push(handler);
    }
    for (const handler of new Set(handlers)) {
      const insert = file.queries.find((query) => query.write && nestedIn(handler, query) && /\b(?:insertInto|insert\s+into)\b/i.test(query.text)
        && !/\bon\s+conflict\s*\(\s*(?:message_id|event_id|delivery_id)\b|\.onConflict\([\s\S]*?\.(?:column|columns)\([\s\S]*?\b(?:message_id|event_id|delivery_id)\b/i.test(query.text));
      if (insert) add(file, insert.at, "inbound_without_dedupe", "Inbound email or webhook insert has no visible message or event deduplication.", handler.name ?? "webhook");
    }
  }
}

function p22(context, add) {
  for (const file of context.files.values()) {
    if (matches(file.path, context.config.migrationPaths) && !matches(file.path, context.config.schemaPaths) && !/^copy-/.test(basename(file.path))) {
      const sql = maskSqlComments(file.code);
      const fresh = new Set();
      let activeTransaction = false;
      for (const { start, text } of sqlStatements(sql)) {
        const at = start + Math.max(0, text.search(/\S/));
        if (/^\s*(?:begin|start\s+transaction)\b/i.test(text)) activeTransaction = true;
        if (/^\s*(?:commit|end|rollback)\b/i.test(text)) activeTransaction = false;
        const create = text.match(new RegExp(`^\\s*create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(${tableIdentifier})\\s*\\(`, "i"));
        if (create) fresh.add(tableName(create[1]));
        const alter = text.match(new RegExp(`^\\s*alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(${tableIdentifier})\\s+`, "i"));
        if (alter && !fresh.has(tableName(alter[1]))) {
          const from = start + alter[0].length;
          for (const clause of columnClauses(text.slice(alter[0].length))) {
            const opening = from + clause.start + Math.max(0, clause.text.search(/\S/));
            const drop = /^\s*drop\s+column\b(?!\s+if\s+exists\b)/i.test(clause.text);
            const addColumn = /^\s*add\s+(?:column\s+)?(?!constraint\b|check\b|unique\b|foreign\b|primary\b)(?:if\s+not\s+exists\s+)?["\w]+\s/i.test(clause.text);
            const declaration = clause.text.replace(/'(?:''|[^'])*'/g, "''");
            if (addColumn && /\bnot\s+null\b/i.test(declaration) && !/\b(?:default|generated)\b/i.test(declaration) && !/\bcheck\s*\(/i.test(declaration)) {
              add(file, opening, "blocking_not_null_column", "Migration adds a NOT NULL column without a default.", clause.text);
            }
            if (/^\s*alter\s+(?:column\s+)?["\w]+\s+(?:set\s+data\s+)?type\b/i.test(declaration)) {
              add(file, opening, "blocking_type_change", "Changing a column type can rewrite the existing table under an exclusive lock.", clause.text);
            }
            if (/^\s*add\s+(?:constraint\s+["\w]+\s+)?(?:check\s*\(|foreign\s+key\b)/i.test(declaration) && !/\bnot\s+valid\b/i.test(declaration)) {
              add(file, opening, "blocking_constraint_validation", "Migration validates an existing table while adding a constraint.", clause.text);
            }
            if (drop) add(file, opening, "unguarded_schema_drop", "Migration drops a column without IF EXISTS.", clause.text);
          }
        }
        const index = text.match(new RegExp(`^\\s*create\\s+(?:unique\\s+)?index\\b(?!\\s+concurrently\\b)[\\s\\S]+?\\bon\\s+(?:only\\s+)?(${tableIdentifier})`, "i"));
        if (index && !fresh.has(tableName(index[1]))) {
          const message = activeTransaction ? "Migration builds an index on an existing table inside a transaction. Use a non-transactional migration for CONCURRENTLY."
            : "Migration builds an index on an existing table without CONCURRENTLY.";
          add(file, at, "blocking_index_build", message, text, [], undefined, "P2");
        }
        if (/^\s*drop\s+table\b(?!\s+if\s+exists\b)/i.test(text)) add(file, at, "unguarded_schema_drop", "Migration drops a table without IF EXISTS.", text);
      }
    }
    if (!file.js || file.test || file.fixture || !matches(file.path, context.config.clientPaths)) continue;
    for (const entry of file.imports) {
      if (entry.dynamic || entry.typeOnly) continue;
      const path = entry.specifier.startsWith(".") && localImportPath(file, entry.specifier, context.files);
      const imported = path && context.files.get(path);
      const dependencies = entry.package ? [{ entry, file }] : (imported?.imports ?? []).map((child) => ({ entry: child, file: imported }));
      for (const dependency of dependencies) {
        const pkg = dependency.entry.package;
        const owned = context.config.heavyClientLibraries[pkg];
        if (!owned || dependency.entry.dynamic || dependency.entry.typeOnly || matches(file.path, owned)) continue;
        add(file, entry.start, "eager_client_dependency", `${pkg} is imported eagerly outside its route area.`, pkg,
          imported ? [item(imported.path, imported.line(dependency.entry.start))] : []);
      }
    }
  }
}

const checks = [p01, p02, p03, p04, p05, p06, p07, p08, p09, p10, p11, p12, p13, p14, p15, p16, p17, p18, p19, p20, p21, p22];
assert.equal(checks.length, rubric.probes.length);

function git(root, args, allowFailure = false) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_CONFIG_COUNT: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_EXTERNAL_DIFF"]) delete env[key];
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status === 0) return result.stdout;
  if (allowFailure) return null;
  throw new Error(`Git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
}

function blastRadius(root, config, options, paths) {
  if (options.diff === undefined && !options.changed) return null;
  git(root, ["rev-parse", "--show-toplevel"]);
  const reference = options.diff ?? "HEAD";
  const commit = git(root, ["rev-parse", "--verify", "--end-of-options", `${reference}^{commit}`], options.changed);
  const sha = (commit ?? git(root, ["hash-object", "-t", "tree", "--stdin"])).trim();
  const raw = git(root, ["diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--name-status", "-z", sha, "--"]);
  const fields = raw.split("\0");
  const changedFiles = [];
  const subsystem = (path) => Object.entries(config.subsystems).find(([, globs]) => matches(path, globs))?.[0] ?? workspace(path);
  function record(status, path, previous) {
    changedFiles.push({ path, status, subsystem: subsystem(path), ...(previous ? { previous_path: previous } : {}), scanned_candidate: paths.has(path) });
  }
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const first = fields[i++];
    if (/^[RC]/.test(status)) record(status, fields[i++], first);
    else record(status, first);
  }
  if (options.changed) {
    for (const path of git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]).split("\0").filter(Boolean)) record("?", path);
  }
  changedFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const subsystems = new Map();
  for (const entry of changedFiles) {
    if (!subsystems.has(entry.subsystem)) subsystems.set(entry.subsystem, []);
    subsystems.get(entry.subsystem).push(entry.path);
  }
  const sorted = [...subsystems].sort(([a, aPaths], [b, bPaths]) => bPaths.length - aPaths.length || (a < b ? -1 : a > b ? 1 : 0));
  const dominant = sorted[0]?.[1].length > changedFiles.length / 2 ? sorted[0][0] : null;
  const churn = changedFiles.filter((entry) => config.scopePaths.length ? !matches(entry.path, config.scopePaths) : dominant && entry.subsystem !== dominant);
  return {
    ref: reference,
    commit: sha,
    changed_files: changedFiles,
    touched_subsystems: sorted.map(([name, files]) => ({ name, files })),
    scope_basis: config.scopePaths.length ? "configured_paths" : dominant ? "majority_subsystem" : "unknown",
    out_of_scope_churn: churn.map(({ path, subsystem: area }) => ({ path, subsystem: area })),
  };
}

function buildContext(files, config, { root, paths, warnings, featureMap }) {
  const sources = [...files.values()].filter((file) => file.js);
  const production = sources.filter((file) => !file.test && !file.fixture);
  const tests = sources.filter((file) => file.test && !file.fixture);
  for (const file of sources) {
    file.imports = imports(file);
    file.namedFunctions = new Map(file.functions.filter(({ name }) => name).map((fn) => [fn.name, fn]));
    file.constStrings = new Map([...file.code.matchAll(/\bconst\s+(\w+)\s*=\s*(["'][^"'\n]+["'])/g)]
      .map((match) => [match[1], plain(match[2])]));
    prepareImports(file, files);
    file.sql = sqlSnippets(file);
    file.queries = queries(file);
  }
  const routes = routeInventory(files, config);
  const schema = parseSchema(files, config);
  const models = modelInventory(files);
  const context = { root, config, files, paths, warnings, sources, production, tests, schema, models, machines: [], ...routes };
  context.usage = schemaUsage(context);
  context.featureMap = featureMap ?? readFeatureMap(context);
  return context;
}

function runChecks(context, ids, blast) {
  const changed = blast ? new Set(blast.changed_files.flatMap(({ path, previous_path }) => previous_path ? [path, previous_path] : [path])) : null;
  const findings = [];
  const ordinals = new Map();
  for (const id of ids) {
    const probe = context.config.probes[id];
    const check = checks[rubric.probes.indexOf(catalog.get(id))];
    const add = (file, offset, rule, message, anchor, related = [], overrideLine, overrideSeverity) => {
      if (!file || matches(file.path, context.config.ignore[id] ?? [])) return;
      const identity = JSON.stringify([id, rule, file.path, normalize(String(anchor ?? ""))]);
      const ordinal = ordinals.get(identity) ?? 0;
      ordinals.set(identity, ordinal + 1);
      if (changed && !changed.has(file.path) && !related.some(({ path }) => changed.has(path))) return;
      const fingerprint = hash(JSON.stringify([rubric.version, identity, ordinal]));
      findings.push({
        id: `${id}-${fingerprint.slice(0, 12)}`, probe: id, rule, severity: overrideSeverity ?? probe.severity, category: probe.category,
        path: file.path, line: overrideLine ?? file.line(offset ?? 0), message, related, fingerprint,
      });
    };
    check(context, add, probe.thresholds);
  }
  return findings.sort((a, b) => a.severity.localeCompare(b.severity) || a.probe.localeCompare(b.probe) || a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule));
}

function readBaseline(path) {
  if (!path) return new Set();
  const baseline = readJson(resolve(path));
  if (baseline?.version !== rubric.version || !Array.isArray(baseline.fingerprints)
    || baseline.fingerprints.some((fingerprint) => typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new Error("Baseline requires the current version and a fingerprint array.");
  }
  return new Set(baseline.fingerprints);
}

function scoreFindings(scoring, findings) {
  const counts = { P0: 0, P1: 0, P2: 0 };
  for (const finding of findings) counts[finding.severity]++;
  const raw = Math.max(0, scoring.scale - Object.entries(counts).reduce((total, [severity, count]) => total + count * scoring.deductions[severity], 0));
  const caps = Object.entries(counts).filter(([severity, count]) => count && scoring.caps[severity] < scoring.scale)
    .map(([severity]) => ({ severity, max_score: scoring.caps[severity] }));
  const score = Math.min(raw, ...caps.map(({ max_score }) => max_score));
  const percentage = score * 100 / scoring.scale;
  const grade = [...scoring.grades].sort((a, b) => b.min_pct - a.min_pct).find(({ min_pct }) => percentage >= min_pct)?.grade ?? null;
  return { by_severity: counts, score, raw_score: raw, score_scale: scoring.scale, grade, caps };
}

export async function auditRepository(options = {}) {
  const started = performance.now();
  const root = realpathSync(resolve(options.dir ?? process.cwd()));
  const config = loadConfig(root, options.config, options.overrides);
  const ids = probeIds(options.probes);
  const warnings = [];
  const baseline = readBaseline(options.baseline);
  const parser = await targetParser(root, warnings);
  const exclude = new Set([options.out, options.baseline, options.writeBaseline].filter(Boolean).map((path) => resolve(path)));
  const { files, paths } = scanRepository(root, config, parser, warnings, exclude);
  const blast = blastRadius(root, config, options, paths);
  if (options.featureMap) {
    const explicit = resolve(options.featureMap);
    const local = relative(root, explicit);
    if (paths.has(local) && !files.has(local)) files.set(local, makeFile(local, readFileSync(explicit, "utf8"), null));
  }
  const context = buildContext(files, config, { root, paths, warnings, featureMap: options.featureMap ? readFeatureMap({ root, files, config }, options.featureMap) : undefined });
  const all = runChecks(context, ids, blast);
  const newFindings = all.filter(({ fingerprint }) => !baseline.has(fingerprint));
  const parserFiles = { "oxc-parser": 0, tokenizer: 0 };
  for (const file of context.sources) parserFiles[file.parser]++;
  if (parser && parserFiles.tokenizer) warnings.push({ code: "parser_fallback", message: `Tokenizer used for ${parserFiles.tokenizer} JS/TS source file(s) the native parser could not parse.` });
  if (!parser) warnings.push({ code: "tokenizer_mode", message: "The target has no usable local oxc-parser. Tokenizer coverage is approximate." });
  const probes = ids.map((id) => {
    const probe = config.probes[id];
    const total = all.filter((finding) => finding.probe === id).length;
    const count = newFindings.filter((finding) => finding.probe === id).length;
    return { ...probe, count, total, baselined_count: total - count };
  });
  const report = {
    version: rubric.version,
    summary: {
      mode: options.diff !== undefined ? "diff" : options.changed ? "changed" : "all",
      parser: parser ? "oxc-parser" : "tokenizer",
      parser_files: parserFiles,
      files_scanned: files.size,
      files_in_scope: blast ? blast.changed_files.filter(({ path }) => files.has(path)).length : files.size,
      runtime_ms: Math.round(performance.now() - started),
      total_findings: all.length,
      new_findings: newFindings.length,
      baselined_count: all.length - newFindings.length,
      probes_run: probes.length,
      ...scoreFindings(config.scoring, all),
    },
    blast_radius: blast,
    probes,
    findings: newFindings,
    state_machines: { models: context.models, candidates: [...new Map(context.machines.map((entry) => [JSON.stringify(entry), entry])).values()] },
    feature_map: {
      path: context.featureMap.path,
      features: context.featureMap.features,
      routes: context.routes,
      tables: [...context.schema.tables.values()].map((table) => ({ name: table.name, ...item(table.file.path, table.file.line(table.at)), columns: [...table.columns.keys()] })),
      tests: context.tests.map((file) => ({ ...item(file.path, 1), cases: assertionBodies(file).length })),
    },
    warnings,
  };
  if (options.writeBaseline) {
    const fingerprints = [...new Set(all.map(({ fingerprint }) => fingerprint))].sort();
    saveJson(options.writeBaseline, { version: rubric.version, fingerprints });
  }
  return report;
}

function saveJson(path, value) {
  const target = resolve(path);
  const staging = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(staging, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(staging, target);
  } catch (error) {
    if (error.code !== "EEXIST") {
      try {
        unlinkSync(staging);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") throw new AggregateError([error, cleanupError], `Cannot save ${target}`);
      }
    }
    throw error;
  }
}

function probeIds(input) {
  const ids = typeof input === "string" ? input.split(",").map((id) => id.trim().toUpperCase()) : input;
  if (ids === undefined) return [...catalog.keys()];
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !catalog.has(id))) throw new Error(`Unknown probe selection: ${input}`);
  return [...new Set(ids)].sort();
}

const help = `Usage: code-probe.mjs [--dir <repo>] [--all | --diff <ref> | --changed]
  [--baseline <file>] [--write-baseline <file>] [--config <file>]
  [--probes <P01,P02,...>] [--feature-map <file>] [--out <file>]
  [--self-test] [--help]
Exit 0 for no new findings, 1 for new findings, 2 for invocation or scan errors.`;

function parseArgs(args) {
  const options = {};
  const values = new Map([
    ["--dir", "dir"], ["--diff", "diff"], ["--baseline", "baseline"], ["--write-baseline", "writeBaseline"],
    ["--config", "config"], ["--probes", "probes"], ["--out", "out"], ["--feature-map", "featureMap"],
  ]);
  const flags = new Map([["--all", "all"], ["--changed", "changed"], ["--self-test", "selfTest"], ["--help", "help"]]);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flags.has(flag)) options[flags.get(flag)] = true;
    else if (values.has(flag) && args[i + 1] && !args[i + 1].startsWith("--")) options[values.get(flag)] = args[++i];
    else throw new Error(`Unknown or incomplete option ${flag}`);
  }
  if ([options.all, options.changed, options.diff !== undefined].filter(Boolean).length > 1) throw new Error("Select one of --all, --changed, or --diff.");
  if (options.out && options.writeBaseline && resolve(options.out) === resolve(options.writeBaseline)) throw new Error("Report and baseline require different output files.");
  return options;
}

function fixtureChecks() {
  return [
    {
      bad: { "engine/nesting.ts": "export function nest(n) { if (n) { for (const item of n) { while (item) { try { work(); } catch (e) { throw e; } } } } }" },
      good: { "engine/nesting.ts": "export function nest(n) { if (!n) return; for (const item of n) { if (!item) continue; work(); } }" },
      rules: ["complex_function"],
    },
    {
      bad: { "engine/forward.ts": "import { target } from './target';\nexport function a(x) { return target(x); }\nexport const b = (x) => target(x);\nexport async function c(x) { return target(x); }\nexport const d = (x) => target(x);\nexport function e(x) { return target(x); }" },
      good: { "engine/index.ts": "export { a } from './a';\nexport * from './b';", "engine/calc.ts": "export function total(n) { return Math.round(n * 100); }" },
      rules: ["wrapper_sprawl", "export_ratio"],
    },
    {
      bad: { "engine/job.ts": "async function run() { while (true) { try { return await attempt(); } catch (error) { await sleep(10); } } }\nfunction later() { try { retry(); } catch { setTimeout(() => retry(), 0); } }" },
      good: { "engine/next-door.ts": 'async function answer() { for (let attempt = 0; attempt < 2; attempt++) { try { return await run(); } catch (error) { if (!["40P01", "40001"].includes(error.code) || attempt) throw error; } } }\nasync function retryBounded() { for (let attempt = 0; attempt < 3; attempt++) { try { return await run(); } catch (error) { await sleep(2 ** attempt * (50 + Math.random())); } } }\nasync function save() { return run().catch(async (error) => { if (error.code !== "40P01") throw error; return run(); }); }' },
      rules: ["retry_policy"],
    },
    {
      bad: { "engine/orders.ts": 'const app = new Hono(); app.post("/api/create-order", (c) => writeOrder(c));', "app/order.ts": 'await fetch("/api/create-order", { method: "POST", signal });' },
      good: { "engine/orders.ts": 'const app = new Hono(); app.post("/api/create-order", (c) => answerNextSave(c)); app.patch("/api/update-order", (c) => runSave(c)); app.post("/api/dispatch", (c) => saveNextChange(c)); app.post("/api/send", (c) => answerSave(c)); app.post("/api/pay", (c) => runNextSave(c)); app.post("/api/new-order", (c) => db.insertInto("order").onConflict((b) => b.doNothing()).execute());', "app/order.ts": 'await fetch("/api/create-order", { method: "POST", signal }); await fetch("/api/dispatch", { method: "POST", headers: {"Idempotency-Key": id}, signal });' },
      rules: ["mutation_without_key", "client_mutation_without_key"],
    },
    {
      bad: { "engine/domain/fees.ts": 'export async function total() { const sdk = new Stripe(); return fetch("/api/rates", { signal: AbortSignal.timeout(500) }).then(() => Date.now()); }' },
      good: { "engine/domain/fees.ts": "export function total(fetchRates, now) { return fetchRates(now()); }", "engine/routes/fee-calculator.ts": 'export async function route() { return fetch("/api/rates"); }' },
      rules: ["hardwired_domain_dependency"],
    },
    {
      bad: { "engine/order.ts": 'const orderStatuses = ["queued", "sent"]; const dispatchThreshold = 5; const route = "/api/orders";', "app/order.ts": 'const orderStatuses = ["sent", "queued"]; const dispatchThreshold = 5; const route = "/api/orders";' },
      good: { "shared/contracts.ts": 'export const orderStatuses = ["queued", "sent"]; export const route = "/api/orders";', "engine/order.ts": 'import { orderStatuses, route } from "../shared/contracts";', "app/order.ts": 'import { orderStatuses, route } from "../shared/contracts";' },
      rules: ["duplicated_contract"],
    },
    {
      bad: { "schema/next.sql": "CREATE TABLE active_orders (order_id int, unused_code text); CREATE TABLE stale_orders (entry_id int);", "engine/order.ts": 'const orders = db.selectFrom("active_orders").select("order_id").limit(5).execute(); const sample = sql`select \'insert into stale_orders\'`; // insert into stale_orders' },
      good: {
        "schema/next.sql": "CREATE TABLE orders (order_id int); CREATE TABLE delivery (item_id int); CREATE TABLE audit.removed (item_id int); CREATE TABLE next.changed (item_id int); CREATE TABLE archived (item_id int); CREATE TABLE lookup (item_id int);",
        "engine/order.ts": 'db.selectFrom("orders").select("order_id").limit(10).execute(); await sql<{ ok: boolean }>`with eligible as (select ${sql`1`}), reserved as (insert into "next"."delivery" (item_id) select 1 from eligible returning *) select * from reserved`.execute(db); db.query("delete from audit.removed where item_id = 1"); const update = "update next.changed set item_id = 2"; db.query(update); db.query("select a.item_id from archived a join lookup l on a.item_id = l.item_id");',
        "src/database.d.ts": "export interface DB {\n  'public.frozen_legacy': Frozen;\n}",
      },
      rules: ["unreferenced_table", "unreferenced_column"],
    },
    {
      bad: { "engine/job.test.ts": 'test("empty", () => { arrange(); }); test("tautology", () => expect(true).toBe(true)); test("mock", () => { const fake = vi.fn(() => 1); expect(fake()).toBe(1); });', "app/css/page.css": ".missing-card { color: red; }", "app/page.html": '<div class="live-card"></div>', "engine/old.ts": Array.from({ length: 8 }, (_, index) => `// const unused${index} = old();`).join("\n") },
      good: { "engine/job.test.ts": 'test("outcome", () => { expect(run(input)).toEqual(expected); });', "app/css/page.css": ".live-card:hover { color: red; }", "app/page.html": '<div class="live-card"></div>' },
      rules: ["test_without_assertions", "tautological_test", "mock_only_test", "unreferenced_css", "commented_code"],
    },
    {
      bad: { "package.json": '{"dependencies":{"lodash":"4","es-toolkit":"1","typescript":"1"}}', "app/package.json": '{"devDependencies":{"typescript":"2"}}', "engine/schema.ts": 'import { groupBy } from "lodash"; import { groupBy as other } from "es-toolkit"; groupBy(rows, key); other(rows, key);' },
      good: { "package.json": '{"devDependencies":{"wrangler":"1"}}', "app/package.json": '{"devDependencies":{"wrangler":"1"}}', "engine/order.ts": 'import { z } from "zod";' },
      rules: ["overlapping_dependencies", "workspace_version_skew"],
    },
    {
      bad: { "app/editor.ts": "function ready() { let isLoading = false; let isSaving = false; let hasError = false; if (isLoading || isSaving || hasError) stop(); draft.status = 'idle'; draft.status = 'pending'; draft.status = 'finished'; }" },
      good: { "app/editor.ts": "// See Editor.tla.\nconst transitions = { idle: ['pending'], pending: ['finished'] };\nfunction ready() { draft.status = 'idle'; draft.status = 'pending'; draft.status = 'finished'; }", "app/docs/statecharts/Editor.tla": "---- MODULE Editor ----\n====", ".claude/skills/formal-portal/Portal.tla": "---- MODULE Portal ----\n====", "app/docs/portal-model/View.tla": "---- MODULE View ----\n====", "app/docs/verification/Walk.tla": "---- MODULE Walk ----\n====", "formal/Retry.tla": "---- MODULE Retry ----\n====" },
      rules: ["coupled_flags", "implicit_transitions"],
    },
    {
      bad: { "docs/live.md": "See `engine/missing.ts` and `/api/removed`. The database table `next.missing_table` is obsolete.\n\nThe table `orders` contains these fields.\n\n| Column | Type |\n| --- | --- |\n| `cost` | int |\n| `code` | int |\n| `name` | text |\n| `color` | text |\n| `shape` | text |\n| `tag` | text |\n\nThe order_stage enum lists `new`, `ready`, `sent`, `read`, `paid`, and `done`.", "schema/next.sql": "create table orders (cost int, code int, name text, color text, shape text, tag text); create type order_stage as enum ('new', 'ready', 'sent', 'read', 'paid', 'done');" },
      good: { "docs/live.md": "See `engine/live.ts` for `/api/orders`. The database table `next.orders` is indexed.", "docs/archive/old.md": "See `engine/frozen.ts`.", "engine/live.ts": 'const app = new Hono(); app.get("/api/orders", requirePartnerSession, handle);', "schema/next.sql": "create table orders (id int);" },
      rules: ["stale_reference", "duplicated_schema_prose", "duplicated_enum_prose"],
    },
    {
      bad: { "app/orders.html": "<main>Orders</main>", "schema/next.sql": "create table orders (id int);" },
      badMap: { path: "docs/feature-map.json", features: [{ id: "ghost", routes: ["/old"], tables: ["missing"], tests: ["app/old.test.ts"] }] },
      good: { "app/orders.html": "<main>Orders</main>", "schema/next.sql": "create table orders (id int);", "app/orders.test.ts": 'test("orders", () => expect(orders.length).toBeGreaterThan(0));' },
      goodMap: { path: "docs/feature-map.json", features: [{ id: "orders", routes: ["PAGE /orders"], tables: ["next.orders"], tests: ["app/orders.test.ts"] }] },
      rules: ["ghost_feature_route", "ghost_feature_table", "ghost_feature_test", "untested_feature", "unmapped_route", "unmapped_table"],
    },
    {
      bad: {
        "engine/server.ts": 'import { partnerLive } from "./live"; const app = new Hono(); app.get("/api/engine/private", (c) => c.json(rows)); app.route("/api/engine", partnerLive); app.use("/api/engine/*", requirePartnerSession);',
        "engine/live.ts": 'export const partnerLive = new Hono().get("/live", requirePartnerSession, connect).get("/private", (c) => c.json(rows));',
        "schema/next.sql": "CREATE TABLE tenant_records (tenant_id uuid, name text);",
      },
      good: {
        "engine/server.ts": 'import { child } from "./child"; import { docMcp } from "./doc-mcp"; import { partnerLive, phonePushRoutes } from "./session"; const app = new Hono(); app.get("/health", health); app.get("/.well-known/stuff", metadata); app.post("/api/sign-in", requestSignIn); app.route("/", claudeResource); app.route("/", trackedLinkRedirects); app.route("/", partnerGoogle); app.route("/api/engine", partnerLive); app.route("/api/engine", phonePushRoutes); app.post("/api/engine/doc/mcp", docMcp); app.all("/api/engine/*", (c) => c.text("Unauthorized", 401)); const authenticated = new Hono(); authenticated.use("/api/engine/*", requirePartnerSession); authenticated.route("/api/engine", child); authenticated.get("/portal/edit", async (c) => { await readSession(c); validatePortalWrite(c); return portalTransaction(c); });',
        "engine/session.ts": 'export const partnerLive = new Hono().get("/live", requirePartnerSession, connect); export const phonePushRoutes = new Hono().use("/phone-push/*", requirePartnerSession).get("/phone-push/config", config).post("/phone-push/register", register);',
        "engine/child.ts": 'export const child = new Hono<{ Bindings: { TOKEN: string; }; }>().get("/record", show);',
        "engine/doc-mcp.ts": 'export function docMcp(c) { if (!verifyBearer(c.req.header("authorization"))) return c.text("Missing token", 401); }',
        "engine/portal.ts": 'export function load() { return portalTransaction(read); }',
        "schema/next.sql": 'CREATE TABLE tenant_records (tenant_id uuid); ALTER TABLE tenant_records ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant_only ON tenant_records USING (tenant_id = current tenant); CREATE TABLE portal_data (id int); CREATE VIEW portal_data_read AS SELECT * FROM portal_data; GRANT SELECT ON portal_data_read TO portal_reader;',
      },
      rules: ["unguarded_route", "incomplete_rls"],
      expected: [["engine/live.ts", "unguarded_route", 1]],
    },
    {
      bad: { "engine/http.ts": "async function read() { try { use(); } catch {} try { get(); } catch { return []; } task().catch(() => {}); const response = await fetch(url); return response.json(); }" },
      good: { "engine/http.ts": 'pool.on("error", () => {}); client.on("error", () => {}); async function read() { try { const response = await fetch(url); if (!response.ok) throw Error(); return response.json(); } catch (error) { console.error(error); throw error; } } function scheduled() { job().catch((error) => console.warn(error)); }' },
      rules: ["swallowed_exception", "swallowed_rejection", "unchecked_fetch_status"],
    },
    {
      bad: { "app/data.ts": 'async function load() { for (const key of keys) { await db.selectFrom("orders").selectAll().execute(); } return fetch(url); }\nuseEffect(() => { void fetch(url); }, []);' },
      good: { "app/data.ts": 'async function load() { await db.selectFrom("orders").selectAll().limit(10).execute(); await db.selectFrom("orders").selectAll().where("id", "=", id).execute(); await db.selectFrom("orders").selectAll().executeTakeFirst(); await db.selectFrom("orders").select((eb) => eb.fn.countAll()).execute(); return fetch(url, { signal: AbortSignal.timeout(500) }); }\nuseEffect(() => { const controller = new AbortController(); void fetch(url, { signal: controller.signal }); return () => controller.abort(); }, []);' },
      rules: ["unbounded_select", "query_in_loop", "fetch_without_abort", "effect_without_abort_cleanup"],
    },
    {
      bad: {
        "engine/service.ts": 'async function mutate() { await db.insertInto("order").values(row).execute(); await db.updateTable("parent").set(data).execute(); }\nawait db.transaction().execute(async (tx) => { await fetch(url); await tx.insertInto("order").values(row).execute(); });',
        "engine/uploads.ts": 'async function quarantine(bucket: R2Bucket, key: string) { const upload = await bucket.createMultipartUpload(key); await upload.complete(parts); } async function wrapper(bucket: R2Bucket, key: string) { await quarantine(bucket, key); } export async function portalUpload(ctx: PortalRouteContext, scan_verdict: ScanVerdict) { const bucket = ctx.env.UPLOADS; await wrapper(bucket, key); await bucket.get(key); await scan_verdict(key); await bucket.delete(key); }',
        "engine/storage.ts": 'async function store(key, trx: Transaction<DB>) { await objectStore.put(key, bytes); } async function read(connection: Saving) { return r2.head(key); } async function list() { return db.transaction().execute(() => storage.list()); }',
      },
      good: {
        "engine/service.ts": 'async function mutate() { const saved = await db.transaction().execute(async (tx) => { await tx.insertInto("order").values(row).execute(); await tx.updateTable("parent").set(data).execute(); }); await publishLiveNotices(saved); await fetch(url); return saved; }\nasync function raw() { await db.query("begin"); await db.query("insert into orders values (1)"); await db.query("update orders set id = 2"); await db.query("commit"); }',
        "engine/uploads.ts": 'const storage = new Map(); async function getOutside(bucket: R2Bucket) { return bucket.get(key); } async function inside(tx: Transaction<DB>, objectStore: Set<string>, r2: Headers) { const bucket = new URLSearchParams(); storage.get(key); objectStore.delete(key); r2.get(key); bucket.get(key); request.headers.get(key); url.searchParams.get(key); return { afterCommit: () => getOutside(remoteBucket) }; }',
      },
      rules: ["writes_outside_transaction", "external_io_in_transaction"],
      expected: [["engine/uploads.ts", "external_io_in_transaction", 5], ["engine/storage.ts", "external_io_in_transaction", 3]],
    },
    {
      bad: { "engine/input.ts": 'async function read(c) { return c.req.json(); }\nasync function receive(res) { return (await res.json()) as ResponseShape; }\nconst raw = JSON.parse(text) as Payload;' },
      good: { "engine/input.ts": 'async function read(c) { const body: unknown = await c.req.json(); if (!isArguments(body)) return new Refusal(400, "invalid_json"); const parsed = parse(body); if (parsed instanceof Refusal) return parsed; return parsed; }\nasync function query(c) { return schema.safeParse(c.req.query()); }\nasync function checked(c) { return checkDoor(await c.req.json()); }\nasync function readSave(c) { return answerSave(await c.req.json()); }' },
      rules: ["unvalidated_request", "unchecked_json_cast"],
    },
    {
      bad: {
        "app/row.tsx": 'el.innerHTML = userText; el.outerHTML = fragment; el.innerHTML = `<p>${esc(name)}</p>`; document.write(data); const ref = "javascript:dynamic"; sql.raw(query); sql.raw(`select ${column} from orders`);',
        "app/test/card.test.ts": 'const contact = "owner@nonreserved-audit-domain.com"; const phone = "(312) 212-9876";',
        "app/key.ts": `const key = "-----BEGIN ${"PRIVATE KEY"}-----";`,
        "engine/page.ts": 'import { html, raw as unescaped } from "hono/html"; function page(c) { return c.html(`${c.req.query("name")}`); } function response(title) { const body = `Welcome ${title}`; return new Response(body, { headers: { "Content-Type": "text/html" } }); } function document(title) { return `<!doctype html><h1>${escapeHtml(title) + title}</h1>`; } function fragment(title) { return html`<h1>${unescaped(title)}</h1>`; }',
      },
      good: {
        "app/row.ts": 'el.textContent = userText; el.innerHTML = ""; el.innerHTML = "<p>Static</p>"; el.innerHTML = `<p>Static</p>`;',
        "engine/next-connection.ts": 'const setup = sql.raw("set local role engine_reader"); const lookup = sql.raw(`select $1`); const name = sql`select ${value}`;',
        "engine/page.ts": 'import { html as markup } from "hono/html"; const renderName = (name) => escapeHtml(name); function page(c, user, rows) { return c.html(`<p data-name="${escapeAttr(user.name)}">${renderName(user.name)} ${encodeURIComponent(user.id)} ${Number(rows.length)} ${rows.length} ${4} ${rows.length ? " ready" : " waiting"}</p>`); } function tour(c, name) { return c.html(markup`<main>${name ? `Hi ${name}` : "Welcome"}</main>`); } function text(name) { return new Response(`Welcome ${name}`); }',
        "server/list.ts": 'function item(name) { return `<li>${esc(name)}</li>`; } function page(name) { return `<ul>${item(name)}</ul>`; }',
        "engine/page.test.ts": 'const fixture = `<p>${user.name}</p>`;',
        "engine/fixtures/page.ts": 'const fixture = `<p>${user.name}</p>`;',
        "app/test/card.test.ts": 'const contact = "owner@example.com"; const phone = "(312) 555-0100";',
      },
      rules: ["unsafe_dom_sink", "escaped_dom_sink", "dynamic_raw_sql", "credential_literal", "fixture_email", "fixture_phone", "unsafe_server_html"],
      expected: [["engine/page.ts", "unsafe_server_html", 4]],
    },
    {
      bad: {
        "engine/money.ts": 'const day = new Date("2026-07-01").toLocaleDateString(); const total = price * quantity + fee; const rounded = commission.toFixed(2);',
        "engine/calendar-date.ts": String.raw`const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; const schema = z.iso.date(); const formats = ["long", "short"].map((month) => new Intl.DateTimeFormat("en-US", { month })); function fromRegex(date) { if (!DATE_RE.test(date)) return; return new Date(date).getMonth(); } function inline(value) { if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return; return new Date(value).getDate(); } function fromSchema(date) { if (!schema.safeParse(date).success) return; return formats.map((format) => format.format(new Date(date))); } function fromGuard(date) { if (!isCalendarDate(date)) return; return new Date(date).getDay(); } function fromLiteral() { const date = "2026-07-01"; const parsed = new Date(date); return parsed.getFullYear(); } function fromSlice(stamp: Date) { const date = stamp.toISOString().slice(0, 10); return new Date(date).toLocaleDateString(); }`,
      },
      good: { "engine/calendar-date.ts": 'const day = Date.parse(`${value}T00:00:00Z`); const other = new Date("2026-07-01T00:00:00Z"); const total = price_cents + fee_cents; const rounded = Decimal(commission).toFixed(2); function dates(ms: number, isoTimestamp: string, existingDate: Date) { return [new Date(ms), new Date(isoTimestamp), new Date(existingDate)]; } function unrelated() { const date = "2026-07-01"; return date; } function epoch(date: number) { return new Date(date); } function overwritten() { let date = "2026-07-01"; date = isoTimestamp; return new Date(date); } function slice(content: string) { const date = content.slice(0, 10); return new Date(date); }' },
      rules: ["bare_calendar_date", "float_money"],
      expected: [["engine/calendar-date.ts", "bare_calendar_date", 6]],
    },
    {
      bad: { "app/test/site.browser.ts": 'test("launch", async () => { await page.waitForTimeout(300); await new Promise((resolve) => setTimeout(resolve, 100)); await page.goto("http://localhost:5432"); const browser = await chromium.launch({}); const n = Math.random(); expect(Date.now()).toBe(0); });' },
      good: { "app/test/site.browser.ts": 'test("launch", async () => { const { chromium } = await import("./browser-harness"); vi.useFakeTimers(); vi.setSystemTime(date); server.listen(0); await page.goto(`http://localhost:${server.address().port}`); const browser = await chromium.launch(); const n = seeded(3); expect(Date.now()).toBe(date.getTime()); });', "app/test/browser-harness.ts": 'export const chromium = { launch: () => playwrightChromium.launch({ args: CHROMIUM_SAFETY_ARGS }) };' },
      rules: ["wall_clock_sleep", "fixed_localhost_port", "unseeded_randomness", "unfrozen_time_assertion", "chromium_without_safety_args"],
    },
    {
      bad: { "engine/ai.ts": 'async function send() { const result = await anthropic.messages.create({ model }); await db.insertInto("result").values({ content: result.content }).execute(); await sendEmail(message); await mail.send(invite); }' },
      good: { "engine/ai.ts": 'async function send() { const result = await anthropic.messages.create({ model, max_tokens: 100 }, { timeout: 1500 }); const parsed = resultSchema.parse(result.content); await db.insertInto("result").values({ content: parsed }).execute(); await sendEmail({ message, idempotency_key: key }); await mail.send({ invite, idempotency_key: key }); }' },
      rules: ["unbounded_llm_call", "unvalidated_ai_write", "unguarded_send"],
    },
    {
      bad: { "schema/add-items.sql": "ALTER TABLE orders ADD COLUMN stamp text NOT NULL; CREATE INDEX item_idx ON items (id); ALTER TABLE items DROP COLUMN label;", "app/home.ts": 'import { Map } from "maplibre-gl"; import Elk from "elkjs";' },
      good: { "schema/next.sql": "CREATE INDEX item_idx ON items (id);", "schema/copy-items.sql": "DROP TABLE orders;", "schema/add-items.sql": "ALTER TABLE orders ADD COLUMN stamp text NOT NULL DEFAULT 'x', ADD CONSTRAINT has_stamp CHECK (stamp IS NOT NULL) NOT VALID; CREATE INDEX CONCURRENTLY item_idx ON items (id); ALTER TABLE items DROP COLUMN IF EXISTS label; CREATE TABLE fresh (id int); CREATE INDEX fresh_idx ON fresh (id);", "app/maps/view.ts": 'import { Map } from "maplibre-gl";', "app/home.ts": 'export async function render() { const Elk = await import("elkjs"); }' },
      rules: ["blocking_not_null_column", "blocking_index_build", "unguarded_schema_drop", "eager_client_dependency"],
    },
  ];
}

function regressionFixtures() {
  return [
    {
      bad: { "engine/fees.ts": 'function f(v) { return v.a ? v.b ? v.c ? v.d ? "a" : "b" : "c" : "d" : "e"; }' },
      good: { "engine/fees.ts": 'function f(rows) { try { for (const row of rows) { if (row.ok) { if (!row.skip) return row; } } } catch { return undefined; } }' },
      counts: { complex_function: 1 },
    },
    {
      bad: { "engine/forward.ts": 'import { read as source, check } from "./data"; export const read = (a, b) => source(\n a,\n b,\n); export async function validate(a, ...values) { return check(a, ...values); }' },
      good: { "engine/adapter.ts": 'import { read } from "./data"; export const flip = (a, b) => read(b, a); export const shape = (a, b) => read(a.trim(), b); export const label = (a) => labels.includes(a);' },
      counts: { wrapper_sprawl: 1 },
    },
    {
      bad: { "engine/task.ts": 'async function retry(operation) { try { return await operation(); } catch { await sleep(20); return retry(operation); } } async function ship(run) { const cap = 4; for (let round = 0; round < cap; round++) { try { return await run(); } catch { const delay = 2 ** round * 25; Math.random(); await sleep(delay); } } }' },
      good: { "engine/task.ts": 'async function once(run) { try { return await run(); } catch { return run(); } } async function read(rows) { for (const row of rows) { try { await load(row); } catch { continue; } } } async function ship(run) { for (let round = 0; round < 2; round++) { try { return await run(); } catch { if (round) throw Error(); } } }' },
      counts: { retry_policy: 2 },
      verify: ({ findings }) => {
        assert.ok(findings.some(({ message }) => /no visible bound/.test(message)), "P03 missed unbounded recursion");
        assert.ok(findings.some(({ message }) => message === "Retry has no jitter."), "P03 jitter must feed the actual wait");
      },
    },
    {
      bad: {
        "engine/routes.ts": 'import { deliver } from "./delivery"; const app = new Hono(); app.put("/orders/:id", (c) => deliver(c)); app.patch("/orders/:id", async (c) => { const idempotency_key = c.req.header("idempotency-key"); await mail.send(c); return c.json({ idempotency_key }); });',
        "engine/delivery.ts": 'export function deliver(c) { return resend.emails.send(c); }',
      },
      good: { "engine/routes.ts": 'const app = new Hono(); app.put("/orders/:id", (c) => answerNextSave(c, () => mail.send(c))); app.patch("/orders/:id", (c) => db.insertInto("order").values(c).onConflict((oc) => oc.column("id").doNothing()).execute());' },
      counts: { mutation_without_key: 2 },
    },
    {
      bad: { "engine/deals/plan.ts": 'import * as io from "node:fs"; import { readFile as read } from "node:fs/promises"; async function plan() { return [new Date(), Date.now(), io.readFileSync(path), await read(path), await fetch(url)]; }' },
      good: { "engine/deals/attention.ts": 'function plan(now = new Date(), send: typeof fetch = fetch, clock = Date.now()) { return [new Date(now), send(url), clock]; }' },
      counts: { hardwired_domain_dependency: 5 },
    },
    {
      bad: {
        "engine/worker.ts": 'import { orders } from "./order"; const app = new Hono(); app.route("/api", orders);',
        "engine/order.ts": 'export const orders = new Hono(); orders.post("/orders/:id/detail", run); export type Input = { title: string; active?: boolean }; export type OrderStage = "ready" | "sent" | "paid";',
        "server/order.ts": 'export const orders = new Hono(); orders.post("/api/orders/:id/detail", run);',
        "app/order.ts": 'export interface Input { active?: boolean; title: string; } export type LabelFilter = "paid" | "sent" | "ready";',
      },
      good: { "engine/order.ts": 'export const orders = new Hono(); orders.post("/api/orders/:id", show);', "app/order.ts": 'fetch("/api/orders/42", { method: "POST" });' },
      counts: { duplicated_contract: 3 },
    },
    {
      bad: {
        "schema/next.sql": "CREATE TABLE notices (message_id text, shared_code text); CREATE TABLE reminders (message_id text, shared_code text);",
        "engine/read.ts": 'const target = "notices"; db.selectFrom(target).select("message_id").execute(); db.selectFrom("reminders").select(["message_id", "shared_code"]).execute();',
      },
      good: {
        "schema/next.sql": "CREATE TABLE history (label text); CREATE TABLE notices (message_id text); CREATE TABLE reminders (message_id text); CREATE TRIGGER t AFTER INSERT ON notices FOR EACH ROW EXECUTE FUNCTION notify();",
        "schema/add-history.sql": "INSERT INTO history (label) VALUES ('x');",
        "engine/next-database.d.ts": "interface DB {\n}",
        "src/next-database.d.ts": 'interface DB {\n "other.orphaned": Entry;\n}',
        "engine/read.ts": 'const table = "reminders"; sql`select r.message_id from ${sql.table(table)} r`.execute(db);',
      },
      counts: { unreferenced_column: 1 },
    },
    {
      bad: {
        "engine/rows.test.ts": 'test("self", () => assert.deepEqual(rows.map((row) => row.id), rows.map((row) => row.id))); test("mock", async () => { const save = mock.fn(async () => ({ saved: true })); const reply = await save(); assert.equal(reply.saved, true); });',
        "app/main.tsx": 'const unused = "abandoned"; export const card = () => <div className="card" data-old={unused} />;',
        "app/main.css": ".card .abandoned { color: red; }",
        "app/dom-card.ts": [
          'import { dom } from "./ui/dom.ts";',
          'const { el, svg } = dom(document);',
          'el("div", { class: "card-title", id: "hero-box", title: "orphan-only" });',
          'el("p", { "className": `card-body ${active ? "card-active" : "card-idle"}` });',
          'el("a", { id: "orphan-only", class: "card-row" });',
          'el("p", { class: `notice-${kind}`, id: `orphan-${kind}` });',
          'svg("g", { class: "card-icon" });',
          'save("div", { class: "orphan-only" });',
          'element(42, { class: "orphan-only" });',
          'paragraph("Copy", { class: "orphan-only" });',
          'button("Save", "orphan-only");',
          'fact("Label", "Value", { class: "orphan-only" });',
        ].join("\n"),
        "app/js/call-mode.js": [
          'element("p", { class: "call-card" });',
          'paragraph(summary, { class: "call-summary" });',
          'button(approval, "call-approve", { id: "call-confirm" });',
        ].join("\n"),
        "app/js/invoice-tracker.js": 'fact("Status", statusLabel(row), { class: "invoice-status" });',
        "app/dom-card.css": [
          ".card-title, #hero-box, .card-body, .card-active, .card-idle, .card-icon, .card-row, .notice-stale { color: red; }",
          ".call-card, .call-summary, .call-approve, #call-confirm, .invoice-status, #orphan-only, .orphan-only { color: red; }",
        ].join("\n"),
      },
      good: {
        "app/main.tsx": 'export function card(ok) { const tone = ok ? "saved" : "draft"; const name = ["record", tone].join("-"); return <div id="record" data-state={tone} className={name} />; } node.classList.toggle("visible"); node.className = "open";',
        "app/main.css": ".record-saved, .record-draft, .visible, .open { color: red; }",
      },
      counts: { tautological_test: 1, mock_only_test: 1, unreferenced_css: 2 },
      verify: ({ findings }) => assert.deepEqual(
        findings.filter(({ path }) => path === "app/dom-card.css").map(({ message }) => message),
        ["No markup or JS/TS string references selector name orphan-only."],
      ),
    },
    {
      bad: { "package.json": '{"dependencies":{"date-fns":"^4.0.0"}}', "app/package.json": '{"dependencies":{"date-fns":"^3.0.0"}}' },
      good: {
        "package.json": '{"dependencies":{"zod":"^4.1.0","lodash":"^4.0.0"}}',
        "app/package.json": '{"dependencies":{"zod":"4.1.12","es-toolkit":"^1.0.0"}}',
        "app/main.ts": 'import { groupBy } from "es-toolkit"; groupBy(items, key);',
        "engine/main.ts": 'import { groupBy } from "lodash"; groupBy(items, key);',
      },
      counts: { workspace_version_skew: 1 },
    },
    {
      bad: {
        "engine/payment-a.ts": '/* Unrelated model: formal/editor.tla */ export function clear(tx) { return sql`update next.deliveries set push_state = \'idle\' where phase = \'open\'`.execute(tx); }',
        "engine/payment-b.ts": 'export function claim(tx) { return tx.updateTable("next.deliveries").set({ push_state: "pending" }).execute(); }',
        "engine/payment-c.ts": 'export function done(tx) { return sql`update next.deliveries set push_state = \'sent\' where phase = \'idle\'`.execute(tx); }',
        "formal/editor.tla": '---- MODULE Editor ----\nVARIABLE editor\n====',
        "schema/next.sql": "create table deal_tour (state text not null, scheduled_for timestamptz not null, confirmed_at timestamptz, cancelled_at timestamptz, completed_at timestamptz, no_show_at timestamptz);",
        "engine/tours.ts": 'type TourRecord = { closed_on: string | null; phase?: string; verdict: string | null }; export const receipt = { settled_on: null, verdict: null, finished_at: ready ? null : now }; function count(tour: TourRecord) { return [tour.closed_on, tour.phase, tour.verdict].length; } function again(result: TourRecord) { return [result.closed_on, result.phase, result.verdict].length; }',
      },
      good: {
        "engine/plan.ts": 'export const reads = () => [sql`select id from task t where t.status = \'ready\'`, sql`select id from task t join team b on b.phase = \'open\' order by t.status = \'done\'`];',
        "schema/next.sql": "create table sync (status text not null, changed_at timestamptz, seen_at timestamptz, synced_at timestamptz, updated_at timestamptz);",
        "engine/dispatch.ts": 'export function dispatch() { row.status = "open"; row.status = "sent"; row.status = "done"; }',
        "formal/Dispatch.tla": "---- MODULE Dispatch ----\nVARIABLE mode\n====",
        "formal/SKILL.md": "Model row status with [the dispatch model](Dispatch.tla).",
      },
      counts: { implicit_transitions: 1, coupled_lifecycle_fields: 3 },
      verify: ({ findings }) => assert.match(findings.find(({ path }) => path === "schema/next.sql").message, /deal_tour has 4 coupled lifecycle fields/),
    },
    {
      bad: {
        "docs/current.md": "# Current\n\n[Missing source](../engine/deleted.ts), [missing heading](#gone). Use PATCH to `/api/orders`.\n\nThe table `orders` contains `code`, `label`, `name`, `marker`, `sort` and `title`.",
        "engine/orders.ts": 'const app = new Hono(); app.get("/api/orders", show);',
        "schema/next.sql": "create table orders (code text, label text, name text, marker text, sort text, title text);",
      },
      good: {
        "docs/current.md": "# Overview\n\n[Current section](#overview) and [handler](../engine/orders.ts).\n\n~~~md\n[Missing source](bad.md) and `engine/deleted.ts`\n~~~",
        "docs/archive/retired.md": "[Missing source](bad.md)",
        "engine/orders.ts": "export const version = 3;",
      },
      counts: { stale_reference: 3, duplicated_schema_prose: 1 },
    },
    {
      bad: { "engine/orders.ts": "export function order() {}" },
      good: { "docs/feature-map.json": '{"features":[]}' },
      goodMap: { path: "docs/feature-map.json", features: [] },
      counts: {},
      verify: ({ context }) => assert.equal(context.warnings.filter(({ code }) => code === "feature_map_missing").length, 1),
    },
    {
      bad: {
        "schema/next.sql": "create table portal_item (id int, portal_account_id int); alter table portal_item enable row level security; create policy use_item on portal_item using (portal_account_id = owner_id);",
        "schema/add-portal-policy.sql": "create policy open_item on portal_item using (1 = 1); create policy open_update on portal_item for update using (portal_account_id = owner_id) with check (true);",
        "engine/portal.ts": 'const router = new Hono(); router.post("/portal/items/:id", async (c) => { const session = await readSession(c); validatePortalWrite(c); const id = c.req.param("id"); return portalTransaction(c, (tx) => tx.updateTable("portal_item").set({ reviewed: true }).where("id", "=", id).execute()); });',
      },
      good: {
        "schema/next.sql": "create table portal_item (id int, portal_account_id int); alter table portal_item enable row level security; create policy use_item on portal_item using (portal_account_id = owner_id);",
        "schema/add-portal-policy.sql": "create policy item_owner on portal_item using ((true) and portal_account_id = owner_id);",
        "engine/portal.ts": 'const router = new Hono(); router.get("/portal/items/:id", async (c) => { const session = await readSession(c); validatePortalWrite(c); return portalTransaction(c, (tx) => tx.selectFrom("portal_item").where("id", "=", c.req.param("id")).where("portal_account_id", "=", session.accountId).execute()); });',
      },
      counts: { unscoped_object_access: 1, permissive_rls_policy: 2 },
      verify: ({ findings }) => assert.equal(findings.filter(({ path }) => path === "schema/add-portal-policy.sql").length, 2),
    },
    {
      bad: {
        "engine/poll.ts": 'async function pull(urls, send: typeof fetch = fetch) { for (const url of urls) { try { await refresh(url); } catch { continue; } } refresh(urls[0]).catch(() => undefined); const [first, second] = await Promise.all([send(urls[0]), send(urls[1])]); return [first.json(), second.json()]; } function chain(url) { return fetch(url).then((reply) => reply.json()); } function background() { fetch(url).catch(() => undefined); doWork().catch(() => {}); } async function unchecked(c) { return c.req.json().catch(() => undefined); }',
      },
      good: {
        "engine/poll.ts": 'function decode(text) { try { return JSON.parse(text); } catch { return null; } } function cleanup(storage) { try { storage.removeItem("x"); } catch { /* best-effort cleanup */ } } async function receive(c) { const input: unknown = await c.req.json().catch(() => undefined); return Input.safeParse(input); } async function guard(request) { const body = await request.json().catch(() => null); if (!body) return refuse(); return body; } async function readReply(res) { const b = await res.json().catch(() => null); if (!isObject(b)) return refuse(); return b; } async function direct(c) { return parseInput(await c.req.json().catch(() => undefined)); } function chain(url) { return fetch(url).then((reply) => { if (!reply.ok) throw Error(); return reply.json(); }); }',
      },
      counts: { swallowed_exception: 1, swallowed_rejection: 4, unchecked_fetch_status: 3 },
    },
    {
      bad: { "engine/orders.ts": 'function perOrder(id) { return db.selectFrom("order_items").where("order_id", "=", id).execute(); } async function all(ids, send: typeof fetch = fetch) { await db.selectFrom("orders").where("amount", ">", 0).execute(); return [await Promise.all(ids.map(perOrder)), await send("/api/orders")]; }' },
      good: {
        "schema/next.sql": "create table orders (code text); create index by_code on orders (code);",
        "engine/orders.ts": 'async function byCode(code, ids) { await db.selectFrom("orders").where("code", "=", code).execute(); for (const id of ids) await db.transaction().execute((tx) => tx.updateTable("orders").set({ ready: true }).where("id", "=", id).execute()); } async function relay(env, req: Request) { return env.LIVE.getByName("x").fetch(req); }',
      },
      counts: { unbounded_select: 1, query_in_loop: 1, fetch_without_abort: 1 },
    },
    {
      bad: {
        "engine/routes.ts": 'import { archive } from "./archive"; function run(id) { return db.transaction().execute((tx) => archive(tx, bucket, id)); }',
        "engine/archive.ts": 'import { copy } from "./storage"; export function archive(tx: Transaction<DB>, files: Bucket, id: string) { return copy(files, id); }',
        "engine/storage.ts": 'export function copy(files: Bucket, id: string) { return files.put(id, bytes); }',
        "engine/write.ts": 'function record() { return db.insertInto("events").values(event).execute(); } function update() { return db.updateTable("orders").set(row).execute(); } async function save() { await record(); await update(); }',
      },
      good: {
        "engine/routes.ts": 'import { nextTransaction } from "./db"; export function archive() { return nextTransaction((tx) => tx.updateTable("order").set(update).execute()); } function nested() { return db.transaction().execute((tx) => archive()); } function save() { return customTransaction(async (tx) => { await tx.insertInto("order").values(row).execute(); await tx.updateTable("parent").set(data).execute(); }); }',
        "engine/db.ts": 'import { publish } from "./storage"; export async function nextTransaction(run: (db: Transaction<DB>) => Promise<void>) { const result = await db.transaction().execute(async (tx) => run(tx)); await publish(); return result; }',
        "engine/storage.ts": 'export async function publish() { return bucket.put(key, blob); }',
      },
      counts: { writes_outside_transaction: 1, external_io_in_transaction: 1 },
      verify: ({ findings }) => assert.deepEqual(findings.find(({ rule }) => rule === "external_io_in_transaction").related,
        [item("engine/routes.ts", 1), item("engine/archive.ts", 1)]),
    },
    {
      bad: { "engine/input.ts": 'async function mutate(c) { const body = await c.req.json(); Date.parse(body.date); await db.insertInto("order").values(body).execute(); } async function form(c) { const input = await c.req.formData(); const key = c.req.header("item-id"); await db.updateTable("order").set({ input }).where("id", "=", key).execute(); } async function multipart(c) { return c.req.parseBody(); }' },
      good: { "engine/input.ts": 'async function write(c) { const body: unknown = await c.req.json(); if (!isArguments(body)) return; const { item, owner } = c.req.query(); if (!isId(item) || !owners.has(owner)) return; return parseOrder(item, body); }' },
      counts: { unvalidated_request: 4 },
    },
    {
      bad: {
        "app/dom.ts": 'function write(node, range, value) { node.srcdoc = value; node.insertAdjacentHTML("afterbegin", value); range.createContextualFragment(value); node.innerHTML = `<p>${esc(value)}</p>` + value; node.innerHTML = `<a href="${esc(value)}">Open</a>`; }',
        "engine/read.ts": 'async function read(col) { return sql`select * from items order by ${ sql.raw(col) }`.execute(db); } async function find(name) { return pool.query("select * from items where name = " + name); }',
        "engine/key.ts": ["postgresql://role:npg_" + "A".repeat(12) + "@db.invalid/name", "re_" + "B".repeat(20), "AIza" + "C".repeat(35), "whsec_" + "D".repeat(24)].map((value, index) => "const value" + index + " = " + JSON.stringify(value) + ";").join("\n"),
      },
      good: {
        "app/dom.ts": 'function options(value) { return `<option>${esc(value)}</option>`; } function render(el, name) { el.innerHTML = options(name); }',
        "engine/site.ts": 'function threadHtml(rows) { return `<ul>${rows.map(row => `<li>${esc(row.label)}</li>`).join("")}</ul>`; } function render(c, rows) { return c.html(`<main>${threadHtml(rows)}</main>`); }',
        "engine/read.test.ts": 'const SEED = "select * from fixture"; sql.raw(SEED); const sender = "portal@allowed-fixture.dev";',
      },
      counts: { unsafe_dom_sink: 5, dynamic_raw_sql: 1, string_built_sql: 1, credential_literal: 4 },
    },
    {
      bad: { "engine/price.ts": 'function close(deal, lease, closeDate: string) { return [new Date(deal.close_on).toLocaleDateString(), Date.parse(deal.date + "T00:00"), new Date(deal.close_on + "T00:00"), new Date(closeDate).getDate(), Number(deal.amount) * 0.03, Number(lease.monthly_rent) * 12]; }' },
      good: { "engine/price.ts": 'const calendarDates = ["long", "short"].map((month) => new Intl.DateTimeFormat("en", { month, timeZone: "UTC" })); function canonical(value) { return new Date(value).toISOString().slice(0, 10) === value; } function print(deal) { const date = "2026-07-01"; return [Date.parse(date), new Date(deal.close_date).getUTCDate(), new Date(date).toISOString(), new Date(date).toLocaleDateString("en", { timeZone: "UTC" }), new Intl.DateTimeFormat("en", { timeZone: "UTC" }).format(new Date(deal.close_date)), ...calendarDates.map((f) => f.format(new Date(date)))]; } function total(amount, price, priceCents, bps) { return [Math.round(Number(amount) * 100), Math.round(parseFloat(price) * 100), Math.round(priceCents * bps / 10000)]; }' },
      counts: { bare_calendar_date: 4, float_money: 2 },
    },
    {
      bad: { "app/clock.test.ts": 'import { setTimeout as wait } from "node:timers/promises"; import { sleep } from "./test-helpers"; test("clock", async () => { await wait(10); await sleep(20); const x = `value-${Math.random()}`; assert.equal(x, new Date().toISOString()); });' },
      good: { "app/clock.test.ts": 'const callback = "http://localhost:4682/oauth"; test("guard", async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await page.route("http://localhost:4682/**", reply); const timeout = new Promise((_, reject) => setTimeout(() => reject(Error()), 500)); await Promise.race([job(), timeout]); });' },
      counts: { wall_clock_sleep: 2, unseeded_randomness: 1, unfrozen_time_assertion: 1 },
    },
    {
      bad: { "engine/ai.ts": 'async function request(env) { const output = await openai.chat.completions.create({ model, messages }); const value = JSON.parse(output.choices[0].message.content); await db.updateTable("order").set({ amount: value.amount }).execute(); await env.AI.run(model, { messages }); await fetch("https://api.anthropic.com/v1/messages", { method: "POST" }); await resend.emails.send(message); } export function email(message: ForwardableEmailMessage) { return db.insertInto("mail").values({ message_id: message.id }).execute(); }' },
      good: { "engine/ai.ts": 'function send(recipients) { return resend.emails.send(recipients); } async function announce() { const subject = "Ready"; const claim = await db.insertInto("claimed").onConflict((c) => c.doNothing()).returning("id").executeTakeFirst(); if (!claim) return; await send({ subject, claim }); } async function complete() { const response = await openai.chat.completions.create({ model, max_completion_tokens: 25 }, { timeout: 500 }); const values = inputSchema.parse(response.output); return db.insertInto("saved").values(values).execute(); } export function email(message: ForwardableEmailMessage) { return db.insertInto("mail").values({ message_id: message.id }).onConflict((c) => c.column("message_id").doNothing()).execute(); }' },
      counts: { unbounded_llm_call: 3, unvalidated_ai_write: 1, unguarded_send: 1, inbound_without_dedupe: 1 },
    },
    {
      bad: {
        "schema/2026-01-01.sql": "begin; create index by_id on orders(id); alter table orders alter column price type numeric(10,2), add constraint positive check(price >= 0), add constraint owner foreign key(owner_id) references owner(id); commit;",
        "app/header.ts": 'import { draw } from "./map/color"; draw();',
        "app/map/color.ts": 'import Map from "maplibre-gl"; export function draw() { return new Map(); }',
      },
      good: { "schema/2026-01-01.sql": "alter table orders add constraint positive check(price >= 0) not valid; create index concurrently by_id on orders(id);", "schema/copy-legacy.sql": "drop table products;", "app/header.ts": 'import type { Map } from "maplibre-gl"; export const id = "header";' },
      counts: { blocking_index_build: 1, blocking_type_change: 1, blocking_constraint_validation: 2, eager_client_dependency: 1 },
      verify: ({ findings }) => assert.match(findings.find(({ rule }) => rule === "blocking_index_build").message, /non-transactional migration/),
    },
  ];
}

function selfTestMode(parser) {
  const allTests = fixtureChecks();
  const regressions = regressionFixtures();
  assert.equal(regressions.length, catalog.size);
  const assertFixture = (fixture, featureMap, probe) => {
    const files = new Map(Object.entries(fixture).map(([path, source]) => [path, makeFile(path, source, parser)]));
    if (parser) {
      for (const file of files.values()) if (file.js) assert.equal(file.parser, "oxc-parser", `Native parser rejected fixture ${file.path}`);
    }
    const config = { ...structuredClone(rubric.defaults), allowedFixtureEmails: ["portal@allowed-fixture.dev"], probes: Object.fromEntries(rubric.probes.map((entry) => [entry.id, entry])) };
    const context = buildContext(files, config, { root: "/", paths: new Set(files.keys()), warnings: [], featureMap: featureMap ?? { path: null, features: [] } });
    return { context, findings: runChecks(context, [probe], null) };
  };
  for (const [index, fixture] of allTests.entries()) {
    const id = rubric.probes[index].id;
    const additional = regressions[index];
    const regression = assertFixture(additional.bad, additional.badMap, id);
    const cleanRegression = assertFixture(additional.good, additional.goodMap, id);
    const counts = {};
    for (const finding of regression.findings) counts[finding.rule] = (counts[finding.rule] ?? 0) + 1;
    assert.deepEqual(counts, additional.counts, `${id} regression findings differ: ${JSON.stringify(regression.findings)}`);
    assert.deepEqual(cleanRegression.findings, [], `${id} flagged a clean regression fixture`);
    additional.verify?.(regression);
    const bad = assertFixture(fixture.bad, fixture.badMap, id);
    const clean = assertFixture(fixture.good, fixture.goodMap, id);
    for (const rule of fixture.rules) assert.ok(bad.findings.some((entry) => entry.rule === rule), `${id} missed ${rule}: ${JSON.stringify(bad.findings)}`);
    for (const [path, rule, count] of fixture.expected ?? []) {
      assert.equal(bad.findings.filter((entry) => entry.path === path && entry.rule === rule).length, count, `${id} ${path} ${rule}`);
    }
    assert.equal(clean.findings.length, 0, `${id} false positives: ${JSON.stringify(clean.findings)}`);
    if (id === "P18") {
      assert.ok(bad.findings.some((entry) => entry.rule === "escaped_dom_sink" && entry.severity === "P2"), "P18 escaped_dom_sink should be P2");
      assert.ok(bad.findings.some((entry) => entry.rule === "unsafe_dom_sink" && entry.severity === "P0"), "P18 unsafe_dom_sink should stay P0");
      assert.ok(bad.findings.some((entry) => entry.rule === "unsafe_server_html" && entry.severity === "P0"), "P18 unsafe_server_html should be P0");
    }
    if (id === "P21") assert.ok(bad.findings.some((entry) => entry.rule === "unguarded_send" && entry.fingerprint && entry.path === "engine/ai.ts"), "P21 should catch mail.send");
    if (id === "P10") assert.equal(clean.context.models.filter((model) => model.linked_from.includes("app/editor.ts")).length, 1);
    for (const finding of bad.findings) assert.match(finding.fingerprint, /^[a-f0-9]{64}$/);
    const shifted = Object.fromEntries(Object.entries(fixture.bad).map(([path, source]) => [path, "\n\n" + source]));
    assert.deepEqual(assertFixture(shifted, fixture.badMap, id).findings.map(({ fingerprint }) => fingerprint).sort(),
      bad.findings.map(({ fingerprint }) => fingerprint).sort(), `${id} fingerprint changed after a line shift`);
  }
  assert.equal(allTests.length, catalog.size);
  const safeRepo = {
    "engine/orders.ts": 'export const orders = new Hono().get("/api/orders", requirePartnerSession, () => db.selectFrom("orders").select("id").limit(10).execute());',
    "engine/orders.test.ts": 'test("orders", () => assert.deepEqual(orderIds(rows), ["synthetic-id"]));',
    "schema/next.sql": "create table orders (id text);",
    "app/orders.html": '<main class="order-list">Orders</main>',
    "app/css/orders.css": ".order-list { display: grid; }",
  };
  const clean = assertFixture(safeRepo, { path: null, features: [] }, "P13");
  assert.deepEqual(runChecks(clean.context, [...catalog.keys()], null), []);
  const template = '/* café 😀 */ const x = \x60outer ${ \x60inner ${ Math.random() }\x60 } ${sql.raw(col)}\x60;';
  const file = makeFile("engine/offsets.ts", template, parser);
  assert.equal(file.parser, parser ? "oxc-parser" : "tokenizer");
  for (const [path, marker] of [["Math.random", "random"], ["sql.raw", "raw"]]) {
    const calls = file.calls.filter((call) => call.path === path);
    assert.equal(calls.length, 1, `${path} should be inventoried once`);
    const index = file.source.indexOf(marker);
    assert.equal(calls[0].at, index, `${path} source offset`);
    assert.equal(Buffer.byteLength(file.source.slice(0, calls[0].at)), Buffer.byteLength(file.source.slice(0, index)));
  }
  const positiveRules = allTests.flatMap((fixture) => fixture.rules).length;
  const regressionFindings = regressions.reduce((total, entry) => total + Object.values(entry.counts).reduce((sum, count) => sum + count, 0), 0);
  return { probes: allTests.length, positiveRules, regressionFindings, cleanFixtures: allTests.length + regressions.length + 1, parser: parser ? "oxc-parser" : "tokenizer" };
}

export async function selfTest(options = {}) {
  const parser = await targetParser(realpathSync(resolve(options.dir ?? process.cwd())), []);
  return [selfTestMode(null), ...(parser ? [selfTestMode(parser)] : [])];
}

if (process.argv[1] && realpathIfPresent(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(help);
    } else if (options.selfTest) {
      for (const result of await selfTest(options)) {
        console.log(`${result.probes}/${catalog.size} probes passed (${result.positiveRules} violation rules, ${result.regressionFindings} exact regression findings, ${result.cleanFixtures} clean fixtures, 0 false positives, ${result.parser}).`);
      }
    } else {
      const report = await auditRepository(options);
      if (options.out) saveJson(options.out, report);
      else console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.summary.new_findings ? 1 : 0;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
