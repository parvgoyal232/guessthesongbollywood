
import page from './index.html';

const norm = s => String(s || '').toLowerCase()
  .replace(/\s*\(.*?\)/g, '')
  .replace(/[^a-z0-9]/g, '');

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return new Response(page, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    if (url.pathname !== '/api' || request.method !== 'POST') {
      return new Response('Not found', { status: 404 });
    }

    try {
      const b = await request.json();

      if (b.action === 'create') {
        b.code = crypto.randomUUID().slice(0, 6).toUpperCase();
      }

      b.code = String(b.code || '').toUpperCase();

      if (!/^[A-F0-9]{6}$/.test(b.code)) {
        throw Error('Invalid room code');
      }

      const room = env.ROOMS.get(env.ROOMS.idFromName(b.code));

      return room.fetch('https://room/api', {
        method: 'POST',
        body: JSON.stringify(b)
      });
    } catch (e) {
      return Response.json({ error: e.message }, { status: 400 });
    }
  }
};

export class Room {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const b = await request.json();
        let r = await this.ctx.storage.get('room');

        if (b.action === 'create') {
          if (r) throw Error('Room collision. Try again.');

          r = {
            code: b.code,
            host: null,
            players: [],
            phase: 'lobby',
            tracks: [],
            round: 0,
            config: {},
            deadline: 0
          };
        }

        if (!r) throw Error('Room not found');

        let p;

        if (['create', 'join'].includes(b.action)) {
          if (r.phase !== 'lobby' || r.players.length >= 12) {
            throw Error('Room closed or full');
          }

          p = {
            id: crypto.randomUUID(),
            name: String(b.name || 'Player').slice(0, 24),
            score: 0,
            stage: 0,
            extra: 0,
            penalty: 0,
            done: false
          };

          r.players.push(p);
          if (!r.host) r.host = p.id;
        } else {
          p = r.players.find(x => x.id === b.token);
          if (!p) throw Error('Invalid session');
        }

        const start = () => {
          r.phase = 'play';
          r.deadline = Date.now() + r.config.seconds * 1000 + 3000;

          for (const player of r.players) {
            Object.assign(player, {
              stage: 0,
              extra: 0,
              penalty: 0,
              done: false
            });
          }
        };

        const advance = () => {
          if (r.phase === 'play' &&
              (Date.now() >= r.deadline ||
               r.players.every(x => x.done))) {
            r.phase = 'reveal';
            r.players.forEach(x => x.done = true);
          }
        };

        advance();

        if (b.action === 'start' &&
            p.id === r.host && r.phase === 'lobby') {
          r.tracks = (b.tracks || []).filter(t =>
            t.trackName &&
            /^https:\/\/[^/]+\.apple\.com\//.test(t.previewUrl)
          ).slice(0, 20);

          if (!r.tracks.length) throw Error('No tracks');

          r.config = {
            seconds: Math.max(15, Math.min(60, Number(b.seconds) || 30)),
            rounds: r.tracks.length
          };

          start();
        }

        if (r.phase === 'play' && !p.done &&
            Date.now() >= r.deadline - r.config.seconds * 1000) {

          if (b.action === 'clip') {
            if (p.stage < 3) p.stage++;
            else p.extra = Math.min(20, p.extra + 1);
          }

          if (b.action === 'guess') {
            if (norm(b.guess) &&
                norm(b.guess) === norm(r.tracks[r.round].trackName)) {

              const base = [10000, 8000, 6000, 3500][p.stage];

              const bonus = Math.round(
                2000 * Math.max(0, r.deadline - Date.now()) /
                (r.config.seconds * 1000)
              );

              p.score += Math.max(
                0, base - p.penalty - p.extra * 500
              ) + bonus;

              p.done = true;
            } else {
              p.penalty += 1000;
            }
          }

          if (b.action === 'give') p.done = true;
        }

        advance();

        if (b.action === 'next' &&
            p.id === r.host && r.phase === 'reveal') {
          if (++r.round >= r.tracks.length) r.phase = 'end';
          else start();
        }

        const t = r.tracks[r.round];

        await this.ctx.storage.put('room', r);
        await this.ctx.storage.setAlarm(Date.now() + 86400000);

        return Response.json({
          code: r.code,
          host: r.host === p.id,
          phase: r.phase,
          round: r.round + 1,
          config: r.config,
          deadline: r.deadline,
          players: r.players.map(({ name, score, done }) => ({
            name, score, done
          })),
          me: {
            score: p.score,
            stage: p.stage,
            extra: p.extra,
            penalty: p.penalty,
            done: p.done
          },
          track: t && r.phase === 'play'
            ? { previewUrl: t.previewUrl }
            : r.phase === 'reveal' ? t : null,
          token: p.id
        });

      } catch (e) {
        return Response.json({ error: e.message }, { status: 400 });
      }
    });
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

