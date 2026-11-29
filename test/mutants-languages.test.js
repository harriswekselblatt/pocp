// Where deep mode plants bugs, by language: not in strings, comments or version lines, and
// with Python's own operators in .py files. E9 phase zero found about half the sampled bugs on
// real Python repos (tinydb, marshmallow) in docstrings and version strings, where no test can
// catch them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OPERATORS, PY_OPERATORS, applySite, codeMask, langOf, mutationSites } from '../src/mutants.js';
import { importedFiles } from '../src/guard-check.js';

const ops = (text, file) => mutationSites(text, file).map((s) => s.op);
const mutate = (text, file, op) => {
  const site = mutationSites(text, file).find((s) => s.op === op);
  assert.ok(site, `no ${op} site in ${JSON.stringify(text)}`);
  return applySite(text, site);
};

test('python: no bugs in docstrings, doctest lines or comments (E9 phase zero, tinydb)', () => {
  const text = [
    'def search(self, cond):',
    '    """',
    '    Search for all documents matching a condition.',
    '',
    "    >>> db.search(where('data') == 5)",
    '    """',
    '    return [d for d in self if cond(d)]  # cond(d) == True',
    '',
  ].join('\n');
  assert.deepEqual(ops(text, 'tinydb/table.py'), []);
});

test('python: no bugs in version strings or version tuples (E9 phase zero, marshmallow)', () => {
  assert.deepEqual(ops("__version__ = '4.9.0'\n", 'src/pkg/__init__.py'), []);
  assert.deepEqual(ops('__version_info__ = (4, 9, 0)\n', 'src/pkg/__init__.py'), []);
  assert.deepEqual(ops('VERSION = (1, 0, 0)\n', 'pkg/version.py'), []);
  // Code that only compares a version still gets bugs.
  assert.deepEqual(ops('ok = version > 0\n', 'pkg/a.py'), ['gt', 'zero-one']);
});

test('python: strings of every quoting are skipped, the code around them is not', () => {
  const lines = [
    "a = 'x == y' if b == 0 else \"p < q\"",
    "m = (r'a and b', f'{x == 1}', b\"0\", n - 1)",
    "s = '''",
    'n == 0 and True',
    "'''",
    "e = 'it\\'s == 0' or c",
    't = """one""" if k < 1 else None',
  ];
  const sites = mutationSites(lines.join('\n'), 'm.py');
  const got = sites.map((s) => `${s.line}:${s.op}`).sort();
  assert.deepEqual(got, ['1:eq', '1:zero-one', '2:minus', '6:py-or', '7:lt'].sort());
});

test('python: the skipped lines of a script entry point', () => {
  assert.deepEqual(ops('if __name__ == "__main__":\n    main()\n', 'cli.py'), []);
});

test('python operators: each makes its swap, only in .py files', () => {
  const cases = {
    'py-and': ['if a and b:', 'if a or b:'],
    'py-or': ['x = a or b', 'x = a and b'],
    'py-true': ['done = True', 'done = False'],
    'py-false': ['done = False', 'done = True'],
    'py-is-not': ['if x is not None:', 'if x is None:'],
    'py-is': ['if x is None:', 'if x is not None:'],
    'py-not-in': ['if k not in d:', 'if k in d:'],
    'py-not': ['if not ok:', 'if ok:'],
  };
  for (const [op, [text, want]] of Object.entries(cases)) assert.equal(mutate(text, 'a.py', op), want, op);
  assert.equal(PY_OPERATORS.length, Object.keys(cases).length);
  for (const [text] of Object.values(cases)) {
    assert.ok(!ops(text, 'a.js').some((o) => o.startsWith('py-')), `a Python edit in a .js file: ${text}`);
    assert.ok(!ops(text).some((o) => o.startsWith('py-')), `a Python edit with no file name: ${text}`);
  }
});

test('python operators: `is not` and `not in` are one site each, never a dangling not', () => {
  assert.deepEqual(ops('if x is not None:', 'a.py'), ['py-is-not']);
  assert.deepEqual(ops('if k not in d:', 'a.py'), ['py-not-in']);
  assert.deepEqual(ops('ok = not x and y', 'a.py').sort(), ['py-and', 'py-not']);
  // Names that contain the keywords are not operators.
  assert.deepEqual(ops('android = notice + island + order', 'a.py'), ['plus', 'plus']);
});

test('javascript: no bugs in strings, comments or template text; template code still counts', () => {
  const text = [
    "const a = 'x === y'; // b === c",
    '/* if (p > q) */ const b = "1 + 1";',
    'const t = `n === 0 ${k === 1 ? `${m + 1}` : 0} == done`;',
    'const v = x === y;',
  ].join('\n');
  const got = mutationSites(text, 'src/a.js').map((s) => `${s.line}:${s.op}`).sort();
  assert.deepEqual(got, ['3:strict-eq', '3:plus', '3:zero-one', '4:strict-eq'].sort());
});

test('javascript: a quote or backtick inside a regex literal opens no string (POCP src/isolate.js)', () => {
  const text = [
    "const quote = (s) => `'${String(s).replace(/'/g, `'\\\\''`)}'`;",
    'const a = x === y;',
    'const r = /[/*`"]/.test(s) && n > 0;',
    'const half = total / 2 / count;',
    'return /a == b/.test(s) ? 1 : 0;',
  ].join('\n');
  const got = mutationSites(text, 'src/isolate.js').map((s) => `${s.line}:${s.op}`).sort();
  assert.deepEqual(got, ['2:strict-eq', '3:and', '3:gt', '3:zero-one', '5:zero-one'].sort());
});

test('javascript: many divisions in a big file are scanned in linear time', () => {
  // Each `/` after a word used to copy the whole file up to it: a 3,000-line file took
  // seconds and a minified bundle over a minute, long enough to time out a running check.
  const lines = Array.from({ length: 30000 }, (_, i) => `const v${i} = a${i} / b${i} === c;`);
  const started = Date.now();
  const sites = mutationSites(lines.join('\n'), 'src/big.js');
  assert.equal(sites.length, 30000);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  const oneLine = mutationSites(lines.join(' '), 'dist/bundle.min.js');
  assert.equal(oneLine.length, 30000);
  // The word before `/` still decides: after `return` it opens a regex, after a name it divides.
  assert.deepEqual(ops('x = n / 2 / k === 1;\nreturn /a == b/.test(s);', 'a.js'), ['strict-eq']);
});

test('a file of unknown language keeps every site, as before', () => {
  assert.equal(codeMask('a = "x == y"', langOf('notes.txt')), null);
  assert.deepEqual(ops('a = "x == y"', 'notes.txt'), ['eq']);
  assert.deepEqual(ops('a = "x == y"'), ['eq']);
});

test('a misread quote only hides the rest of its own line', () => {
  // An apostrophe in a JS regex or a Rust lifetime-like token: the next line is still code.
  const text = "const r = /it's/;\nconst v = a === b;";
  assert.deepEqual(mutationSites(text, 'a.js').map((s) => s.line), [2]);
  assert.deepEqual(mutationSites("fn f<'a>(x: &'a u8) {}\nlet v = a == b;", 'a.rs').map((s) => [s.line, s.op]), [[2, 'eq']]);
});

test('the shared operator list is unchanged', () => {
  assert.equal(OPERATORS.length, 16);
});

// ---------------------------------------------------------------- every language POCP lists

// For each language: a code file whose comment, doc comment and string hold operators, and a
// test file that reaches it the usual way for that language. The guard plants bugs first in
// the code a changed test reaches (importedFiles), and only in code (mutationSites).
const LANGS = {
  python: {
    code: ['src/calc/ops.py', '"""Docs: clamp(5, 0, 3) == 3"""\n\n\ndef clamp(x, lo, hi):\n    # lo when x < lo\n    return lo if x < lo else x\n'],
    test: ['tests/test_clamp.py', 'from calc import ops\n\n\ndef test_clamp():\n    assert ops.clamp(-1, 0, 3) == 0\n'],
    sites: ['6:lt'],
  },
  javascript: {
    code: ['src/calc.js', '/** clamp(5, 0, 3) === 3 */\nexport function clamp(x, lo) {\n  // lo when x < lo\n  return x < lo ? lo : `x < lo: ${x}`;\n}\n'],
    test: ['test/clamp.test.js', "import { clamp } from '../src/calc.js';\n"],
    sites: ['4:lt'],
  },
  typescript: {
    // ESM TypeScript imports name the .js file the .ts compiles to.
    code: ['src/calc.ts', '/** clamp(5, 0, 3) === 3 */\nexport function clamp(x: number, lo: number): number {\n  return x < lo ? lo : x; // x < lo\n}\n'],
    test: ['test/clamp.test.ts', "import { clamp } from '../src/calc.js';\n"],
    sites: ['3:lt'],
  },
  go: {
    // A Go test lives in the package it tests: no import names the code.
    code: ['calc/calc.go', '// Clamp(5, 0, 3) == 3\npackage calc\n\nfunc Clamp(x, lo int) int {\n\tif x < lo {\n\t\treturn lo\n\t}\n\treturn x // x < lo\n}\n'],
    test: ['calc/calc_test.go', 'package calc\n\nimport "testing"\n\nfunc TestClamp(t *testing.T) {}\n'],
    sites: ['5:lt'],
  },
  rust: {
    code: ['src/ops.rs', "//! clamp(5, 0, 3) == 3\npub fn clamp<'a>(x: i32, lo: i32) -> i32 {\n    let _q = '\"';\n    if x < lo { lo } else { x } // x < lo\n}\n"],
    test: ['tests/ops.rs', 'use calc_probe::ops::clamp;\n\n#[test]\nfn clamps() {}\n'],
    sites: ['4:lt'],
  },
  java: {
    // A JUnit test in the same package needs no import.
    code: ['src/main/java/com/acme/Calc.java', 'package com.acme;\n\n/** clamp(5, 0, 3) == 3 */\npublic final class Calc {\n    static int clamp(int x, int lo) { return x < lo ? lo : x; } // x < lo\n}\n'],
    test: ['src/test/java/com/acme/ClampCheck.java', 'package com.acme;\n\nimport org.junit.jupiter.api.Test;\n\nclass ClampCheck {}\n'],
    sites: ['5:lt'],
  },
  ruby: {
    code: ['lib/calc.rb', "# clamp(5, 0, 3) == 3\nmodule Calc\n  VERSION = '1.0.0'\n  def self.clamp(x, lo) = x < lo ? lo : x\nend\n"],
    test: ['test/clamp_check.rb', "require 'minitest/autorun'\nrequire 'calc'\n"],
    sites: ['4:lt'],
  },
  csharp: {
    code: ['src/Acme/Calc.cs', 'namespace Acme;\n\n/// <summary>Clamp(5, 0, 3) == 3</summary>\npublic static class Calc\n{\n    public static int Clamp(int x, int lo) => x < lo ? lo : x; // x < lo\n    public static string Doc = @"x < lo";\n}\n'],
    test: ['tests/Acme.Tests/ClampChecks.cs', 'using Acme;\nusing Xunit;\n\npublic class ClampChecks {}\n'],
    sites: ['6:lt'],
  },
  php: {
    // PSR-4: App\\Calc lives in src/Calc.php.
    code: ['src/Calc.php', "<?php\nnamespace App;\n\n/** clamp(5, 0, 3) == 3 */\nfinal class Calc\n{\n    public static function clamp(int $x, int $lo): int { return $x < $lo ? $lo : $x; } // $x < $lo\n    const DOC = '$x < $lo'; # $x < $lo\n}\n"],
    test: ['tests/ClampCheck.php', "<?php\nuse App\\Calc;\nuse PHPUnit\\Framework\\TestCase;\n"],
    sites: ['7:lt'],
  },
};

for (const [lang, { code, test: [testPath, testText], sites }] of Object.entries(LANGS)) {
  test(`${lang}: the test reaches its code file, and bugs go only in code`, () => {
    // Test names avoid the naming convention (ClampCheck, clamp_check) so the import, package
    // or module link is what is tested; a decoy file of the same name elsewhere is not linked.
    const decoy = `vendor/other/${code[0].split('/').pop()}`;
    const known = new Set([code[0], testPath, decoy, 'README.md']);
    assert.deepEqual([...importedFiles(testPath, testText, known)], [code[0]]);
    const got = mutationSites(code[1], code[0]).map((s) => `${s.line}:${s.op}`);
    assert.deepEqual(got, sites);
  });
}

test('the naming convention links a test to its code in every language', () => {
  const pairs = [
    ['tests/test_ops.py', 'pkg/ops.py'],
    ['calc/calc_test.go', 'calc/calc.go'],
    ['test/calc.test.ts', 'src/calc.ts'],
    ['spec/calc_spec.rb', 'lib/calc.rb'],
    ['src/test/java/a/CalcTest.java', 'src/main/java/a/Calc.java'],
    ['tests/CalcTests.cs', 'src/Calc.cs'],
    ['tests/CalcTest.php', 'src/Calc.php'],
    ['tests/calc.rs', 'src/calc.rs'],
  ];
  for (const [t, c] of pairs) assert.deepEqual([...importedFiles(t, '', new Set([t, c]))], [c], t);
  // Helpers are not a subject: tests/conftest.py names no conftest.py source.
  assert.deepEqual([...importedFiles('tests/conftest.py', '', new Set(['tests/conftest.py', 'src/conftest.py']))], []);
});

test('python links: src layout, submodules named in from-imports, relative imports', () => {
  const known = new Set(['src/pkg/__init__.py', 'src/pkg/validate.py', 'src/pkg/fields.py', 'src/pkg/other.py', 'tests/helpers.py', 'tests/test_x.py']);
  const got = [...importedFiles('tests/test_x.py', 'from pkg import validate, fields as f\nfrom .helpers import thing\n', known)].sort();
  assert.deepEqual(got, ['src/pkg/__init__.py', 'src/pkg/fields.py', 'src/pkg/validate.py', 'tests/helpers.py']);
});

test('python links: a from-import list in parentheses over several lines', () => {
  const known = new Set(['src/pkg/__init__.py', 'src/pkg/a.py', 'src/pkg/b.py', 'src/pkg/c.py', 'tests/test_x.py']);
  const got = [...importedFiles('tests/test_x.py', 'from pkg import (\n    a,\n    b as bee,  # c\n)\n', known)].sort();
  assert.deepEqual(got, ['src/pkg/__init__.py', 'src/pkg/a.py', 'src/pkg/b.py']);
});

test('python links: a line of dots after `from` is read in linear time', () => {
  // `([\w.]*)` after `(\.*)` backtracked quadratically: 40,000 dots took seconds, and a test
  // file (a docstring is enough) could stall the check while the old tests were running.
  const known = new Set(['src/pkg/__init__.py', 'src/pkg/a.py', 'tests/test_x.py']);
  const text = `"""\nfrom ${'.'.repeat(100000)}\n"""\nfrom pkg import a\n`;
  const started = Date.now();
  const got = [...importedFiles('tests/test_x.py', text, known)].sort();
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  assert.deepEqual(got, ['src/pkg/__init__.py', 'src/pkg/a.py']);
  // Dotted and relative module names still read as before.
  const known2 = new Set(['src/pkg/sub/__init__.py', 'src/pkg/sub/b.py', 'tests/helpers.py', 'tests/test_x.py']);
  assert.deepEqual([...importedFiles('tests/test_x.py', 'from pkg.sub import b\nfrom . import helpers\n', known2)].sort(),
    ['src/pkg/sub/__init__.py', 'src/pkg/sub/b.py', 'tests/helpers.py']);
});

test('go links: an external test package imports the package by module path', () => {
  const known = new Set(['calc/calc.go', 'calc/calc_test.go', 'other/other.go', 'xtest/calc_ext_test.go']);
  assert.deepEqual([...importedFiles('xtest/calc_ext_test.go', 'package xtest\n\nimport (\n\t"testing"\n\t"example.com/probe/calc"\n)\n', known)], ['calc/calc.go']);
});

test('arithmetic next to a string is not a bug site: it only crashes (E9, marshmallow)', () => {
  const text = 'PAT = r"(?:[A-Z0-9" + LETTERS + r"-]{0,61}"\ntotal = a + b\nmsg = "n: " + str(n)\n';
  assert.deepEqual(mutationSites(text, 'src/m/validate.py').map((s) => `${s.line}:${s.op}`), ['2:plus']);
  assert.deepEqual(mutationSites("const s = 'a' + b + c;", 'a.js').map((s) => s.op), ['plus']);
  // Joined across lines, as marshmallow builds its URL regex.
  assert.deepEqual(mutationSites('R = (\n    r"(?:[A-Z0-9"\n    + LETTERS\n    + r"-]{0,61}"\n)\nn = a\n    + b\n', 'v.py').map((s) => `${s.line}:${s.op}`), ['7:plus']);
});
