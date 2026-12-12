// Optional Linux adapter for the shared inline Blueprint assertions. Run under
// xvfb-run on headless hosts. Each page gets an ephemeral WebKitGTK context.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export async function openWebKitGTK() {
  const pages = new Set();
  return {
    close: () => Promise.all([...pages].map(page => page.close())),
    async newPage({ width, height }, theme) {
      let child, lines, exited, diagnostic = '';
      const record = error => { diagnostic = (diagnostic + error).slice(-2048); };
      async function response() {
        const timeout = setTimeout(() => {
          record('WebKitGTK timed out');
          child.kill('SIGKILL');
        }, 15000);
        try {
          const line = await lines.next();
          if (line.done) {
            await exited;
            throw Error(diagnostic.trim() || 'WebKitGTK exited before responding');
          }
          const message = JSON.parse(line.value);
          if (message.error) throw Error(message.error);
          page.requests = message.requests;
          page.errors = message.errors;
          return message.value;
        } finally {
          clearTimeout(timeout);
        }
      }
      const page = {
        errors: [], requests: [],
        async goto(url) {
          const target = new URL(url);
          if (child || target.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(target.hostname) ||
              target.username || target.password) throw Error('Expected one loopback Blueprint URL per page');
          const script = join(import.meta.dirname, 'webkit-gtk.py');
          child = spawn(process.env.BOARD_WEBKIT_PYTHON || 'python3', [script, url, width, height, theme]);
          exited = new Promise(resolve => child.once('close', resolve));
          child.on('error', record);
          child.stdin.on('error', record);
          child.stderr.on('data', record);
          lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
          if (await response() !== url || !page.requests.includes(url)) throw Error('WebKitGTK did not load the requested Blueprint');
          const size = await page.evaluate(() => [innerWidth, innerHeight, matchMedia('(prefers-color-scheme: dark)').matches]);
          if (size[0] !== width || size[1] !== height || size[2] !== (theme === 'dark')) throw Error('WebKitGTK viewport or theme mismatch');
        },
        evaluate(fn, ...args) {
          child.stdin.write(JSON.stringify(`(${fn})(...${JSON.stringify(args)})`) + '\n');
          return response();
        },
        async close() {
          pages.delete(page);
          if (!child) return;
          child.stdin.end();
          const timeout = setTimeout(() => child.kill('SIGKILL'), 1500);
          await exited;
          clearTimeout(timeout);
        },
      };
      pages.add(page);
      return page;
    },
  };
}
