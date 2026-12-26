// The admission gate's branches on fake connections. The shutdown e2e spec proves the same gate
// on the built API; this file reaches the one branch a running API shows only between the signal
// and the HTTP server's close: a request on a connection with no request running. How a connection
// closes behind its last answer is shown on real sockets, because only the kernel makes a reset.
import { EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type AddressInfo, connect, Socket } from 'node:net';
import { createAdmissionGate } from './admission-gate';

function connection() {
  let flushed: (() => void) | undefined;
  const socket = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroy: jest.fn(),
    destroySoon: jest.fn(),
    push: jest.fn(),
    end: jest.fn((done: () => void) => {
      socket.writableEnded = true;
      flushed = done;
    }),
    /** The last byte of the answer has left. */
    flush: () => flushed?.(),
  });
  return socket;
}

function exchange(socket: ReturnType<typeof connection>, headersSent = false) {
  const response = Object.assign(new EventEmitter(), { headersSent, setHeader: jest.fn() });
  const resume = jest.fn();
  return {
    resume,
    request: { socket, method: 'POST', resume } as unknown as IncomingMessage,
    response,
    asResponse: response as unknown as ServerResponse,
    next: jest.fn(),
  };
}

describe('createAdmissionGate', () => {
  it('passes requests on until it is stopped', () => {
    const gate = createAdmissionGate();
    const socket = connection();
    const first = exchange(socket);
    gate.middleware(first.request, first.asResponse, first.next);
    first.response.emit('close');
    expect(first.next).toHaveBeenCalledTimes(1);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(socket.destroySoon).not.toHaveBeenCalled();
    expect(socket.end).not.toHaveBeenCalled();
  });

  it('drops a request on a connection with no request running and destroys the connection', () => {
    const gate = createAdmissionGate();
    const socket = connection();
    gate.stop();
    const late = exchange(socket);
    gate.middleware(late.request, late.asResponse, late.next);
    expect(late.next).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('reads and discards the body of a request dropped behind a running answer', () => {
    const gate = createAdmissionGate();
    const socket = connection();
    const running = exchange(socket);
    gate.middleware(running.request, running.asResponse, running.next);
    gate.stop();
    const late = exchange(socket);
    gate.middleware(late.request, late.asResponse, late.next);
    // Unread bytes would turn the close after the answer into a reset that cuts it short.
    expect(late.resume).toHaveBeenCalledTimes(1);
    expect(running.resume).not.toHaveBeenCalled();
  });

  it('keeps a running answer when a request arrives behind it, then closes the connection', () => {
    const gate = createAdmissionGate();
    const socket = connection();
    const running = exchange(socket);
    const sent = exchange(socket, true);
    gate.middleware(running.request, running.asResponse, running.next);
    gate.middleware(sent.request, sent.asResponse, sent.next);
    gate.stop();
    const late = exchange(socket);
    gate.middleware(late.request, late.asResponse, late.next);
    expect(late.next).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(running.response.setHeader).not.toHaveBeenCalled(); // Node would send no answer behind it
    expect(sent.response.setHeader).not.toHaveBeenCalled();

    running.response.emit('close');
    expect(socket.end).not.toHaveBeenCalled(); // another answer still runs on it
    expect(socket.destroy).not.toHaveBeenCalled();
    sent.response.emit('close');
    expect(socket.end).toHaveBeenCalledTimes(1);
  });

  it('gives a connection its own destroy back when closing the idle ones fails', () => {
    const gate = createAdmissionGate();
    const server = {
      closeIdleConnections: () => {
        throw new Error('fake failure');
      },
    };
    const socket = Object.assign(new Socket(), { server });
    const running = exchange(socket as unknown as ReturnType<typeof connection>);
    gate.middleware(running.request, running.asResponse, running.next);
    gate.stop();
    expect(() => {
      server.closeIdleConnections();
    }).toThrow('fake failure');
    expect(Object.hasOwn(socket, 'destroy')).toBe(false);
  });

  describe('the close behind the last answer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    function ended() {
      const gate = createAdmissionGate();
      const socket = connection();
      const running = exchange(socket);
      gate.middleware(running.request, running.asResponse, running.next);
      gate.stop();
      // Node's own call after an answer with `Connection: close`, then the gate's.
      socket.destroySoon();
      expect(socket.end).toHaveBeenCalledTimes(1);
      running.response.emit('close');
      expect(socket.end).toHaveBeenCalledTimes(1);
      return socket;
    }

    it('gives the client two seconds from the moment the answer has left', () => {
      const socket = ended();
      jest.advanceTimersByTime(60_000); // a slow client is still reading
      expect(socket.destroy).not.toHaveBeenCalled();
      socket.flush();
      jest.advanceTimersByTime(1_999);
      expect(socket.destroy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(socket.destroy).toHaveBeenCalledTimes(1);
    });

    it('waits no longer than the client', () => {
      const socket = ended();
      socket.flush();
      expect(jest.getTimerCount()).toBe(1);
      socket.emit('close');
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

describe('createAdmissionGate on a real connection', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  /**
   * One answer of `size` bytes to a client that does not read yet, on a server that has been told
   * to stop. Its headers have left before that, unless `begun` is false: then they say
   * `Connection: close`. The client leaves its side open, as some proxies do.
   */
  async function answering(
    size: number,
    { begun = true, request: first = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n' } = {},
  ) {
    const gate = createAdmissionGate();
    const requests: { response: ServerResponse; served: boolean }[] = [];
    const server = createServer((request, response) => {
      const entry = { response, served: false };
      requests.push(entry);
      gate.middleware(request, response, () => {
        entry.served = true;
        response.setHeader('Content-Length', size);
        if (begun) response.write('x');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    cleanups.push(() => {
      client.destroy();
      server.closeAllConnections();
      server.close();
    });
    const received: Buffer[] = [];
    let reset: Error | undefined;
    client.on('data', (chunk: Buffer) => received.push(chunk));
    client.on('error', (error) => (reset = error));
    client.pause();
    const arrived = once(server, 'request');
    client.write(first);
    await arrived;
    gate.stop();
    const response = requests[0]?.response;
    if (response === undefined) throw new Error('The first request did not arrive.');
    return {
      server,
      client,
      response,
      /** Hands over the rest of the answer; resolves once its last byte has left the process. */
      finish: async () => {
        response.end('x'.repeat(begun ? size - 1 : size));
        await once(response, 'close');
      },
      /** Reads to the end of the answer: all of it, no reset, and nothing else was served. */
      expectWhole: async () => {
        client.resume();
        await Promise.race([once(client, 'end').catch(() => undefined), once(client, 'close')]);
        const text = Buffer.concat(received).toString('latin1');
        expect(text.length - text.indexOf('\r\n\r\n') - 4).toBe(size);
        expect(reset).toBeUndefined();
        expect(requests.filter(({ served }) => served)).toHaveLength(1);
      },
    };
  }

  const queued = (length: number) =>
    `POST /late HTTP/1.1\r\nHost: x\r\nContent-Length: ${String(length)}\r\n\r\n`;
  /** More than the kernel takes from a server whose client does not read. */
  const LARGE = 16_000_000;
  /** The kernel takes it at once, and more than it hands to a client that does not read. */
  const SMALL = 300_000;

  it('keeps an answer that waits for a slow client when a request arrives behind it', async () => {
    const { server, client, response, expectWhole } = await answering(LARGE);
    response.end('x'.repeat(LARGE - 1));
    const late = once(server, 'request');
    client.write(queued(200_000) + 'x'.repeat(200_000));
    await late;
    expect(response.writableFinished).toBe(false);
    await expectWhole();
  });

  it.each([
    ['headers left before the signal', true],
    ['headers say Connection: close', false],
  ])(
    'keeps an answer that ends while the request behind it is still being sent: %s',
    async (_name, begun) => {
      const { server, client, finish, expectWhole } = await answering(SMALL, { begun });
      const late = once(server, 'request');
      client.write(queued(400_000) + 'x'.repeat(200_000));
      await late;
      await finish();
      // Twice: a closed server answers the first with a reset, which the second one meets.
      for (let part = 0; part < 2; part += 1) {
        await new Promise((resolve) => client.write('x'.repeat(100_000), resolve));
      }
      await expectWhole();
    },
  );

  it('keeps an answer that has just ended when a request arrives after it', async () => {
    const { client, finish, expectWhole } = await answering(SMALL);
    await finish();
    client.write(queued(1_000) + 'x'.repeat(1_000));
    await expectWhole();
  });

  it('keeps both when the server closes its idle connections, however often', async () => {
    const slow = await answering(LARGE);
    slow.response.end('x'.repeat(LARGE - 1));
    slow.server.close();
    slow.server.closeIdleConnections();
    expect(slow.response.writableFinished).toBe(false);
    await slow.expectWhole();

    const ended = await answering(SMALL);
    await ended.finish();
    ended.server.close();
    ended.server.closeIdleConnections();
    ended.client.write(queued(1_000) + 'x'.repeat(1_000));
    await ended.expectWhole();
  });

  it('keeps an answer handed over when the client then ends its side', async () => {
    const { server, client, response, expectWhole } = await answering(LARGE);
    const late = once(server, 'request');
    client.write(queued(400_000) + 'x'.repeat(200_000));
    await late;
    response.end('x'.repeat(LARGE - 1));
    client.end('x'.repeat(200_000));
    await expectWhole();
  });

  it('still ends a running request whose client leaves', async () => {
    const { server, client, response } = await answering(SMALL);
    const late = once(server, 'request');
    client.write(queued(400_000) + 'x'.repeat(200_000));
    await late;
    const closed = once(response, 'close');
    client.end();
    await closed;
    expect(response.writableEnded).toBe(false);
  });

  it('keeps it when a slow client is still reading as the time to close is over', async () => {
    const { server, client, response, expectWhole } = await answering(LARGE);
    response.end('x'.repeat(LARGE - 1));
    const late = once(server, 'request');
    client.write(queued(400_000) + 'x'.repeat(200_000));
    const [{ socket }] = (await late) as [IncomingMessage];
    client.write('x'.repeat(200_000));
    client.resume();
    await once(response, 'close');
    client.pause(); // the kernel holds the end of the answer
    await once(socket, 'close');
    await expectWhole();
  });

  it.each([
    ['behind an answer', false],
    ['after an answer', true],
  ])('parses hardly any of the requests a client goes on sending %s', async (_name, after) => {
    const { server, client, finish, expectWhole } = await answering(SMALL);
    if (after) await finish();
    let parsed = 0;
    const late = once(server, 'request');
    server.on('request', () => (parsed += 1));
    const flood = 'GET /late HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(20_000);
    client.write(flood);
    const [{ socket }] = (await late) as [IncomingMessage];
    while (socket.bytesRead < flood.length) await new Promise((resolve) => setTimeout(resolve, 5));
    // Those of the piece Node was parsing when the first one was dropped, 64 KiB at most.
    expect(parsed).toBeLessThan(3_000);
    if (!after) await finish();
    await expectWhole();
  });

  it.each([
    ['in turn', [0, 1], false],
    ['in turn, headers left before the signal', [0, 1], true],
    ['the second one first', [1, 0], false],
  ])(
    'sends every answer that was running on one connection, then closes it: %s',
    async (_name, order, begun) => {
      const gate = createAdmissionGate();
      const responses: ServerResponse[] = [];
      const server = createServer((request, response) => {
        gate.middleware(request, response, () => {
          if (begun) response.write('x');
          responses.push(response);
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
      cleanups.push(() => {
        client.destroy();
        server.close();
      });
      let received = '';
      client.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
      const second = new Promise<void>((resolve) => {
        server.on('request', () => {
          if (responses.length === 2) resolve();
        });
      });
      client.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(2));
      await second;
      gate.stop();
      server.close();
      for (const index of order) {
        responses[index]?.end(`answer ${String(index)}`);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await once(client, 'end');
      expect(received.match(/answer \d/g)).toEqual(['answer 0', 'answer 1']);
      expect(received.match(/Connection: close/g)).toEqual(begun ? null : ['Connection: close']);
    },
  );

  it('reads the body of a running upload to its end, also with a request behind it', async () => {
    const gate = createAdmissionGate();
    let running: IncomingMessage | undefined;
    const server = createServer((request, response) => {
      gate.middleware(request, response, () => {
        running = request;
        request.on('end', () => response.end('stored'));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
    cleanups.push(() => {
      client.destroy();
      server.close();
    });
    let received = '';
    client.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
    const arrived = once(server, 'request');
    client.write(queued(400_000) + 'x'.repeat(100_000));
    await arrived;
    gate.stop();
    client.write('x'.repeat(300_000) + queued(100_000) + 'x'.repeat(100_000));
    let length = 0;
    running?.on('data', (chunk: Buffer) => (length += chunk.length));
    await once(client, 'end');
    expect(length).toBe(400_000);
    expect(received).toContain('stored');
  });

  it.each([
    ['the request behind its answer', 'GET / HTTP/1.1\r\nHost: x\r\n\r\n', queued(1_000_000_000)],
    ['the request that was answered', queued(1_000_000_000), ''],
  ])('cuts a client that goes on sending without end: %s', async (_name, request, behind) => {
    const { server, client, finish, expectWhole } = await answering(SMALL, { request });
    if (behind !== '') {
      const late = once(server, 'request');
      client.write(behind);
      await late;
    }
    const sending = setInterval(() => client.write('x'.repeat(1_000)), 20);
    cleanups.push(() => {
      clearInterval(sending);
    });
    const whole = expectWhole();
    await finish();
    const since = performance.now();
    const closed = once(server, 'close');
    server.close();
    await closed;
    const waited = performance.now() - since;
    expect(waited).toBeGreaterThan(1_900);
    expect(waited).toBeLessThan(3_000);
    await whole;
  });

  it('cuts a client that never ends its request, so the server can close', async () => {
    const { server, client, finish } = await answering(SMALL);
    client.write(queued(1_000_000_000));
    client.resume();
    await finish();
    const since = performance.now();
    const closed = once(server, 'close');
    server.close();
    await closed;
    const waited = performance.now() - since;
    expect(waited).toBeGreaterThan(1_900);
    expect(waited).toBeLessThan(5_000);
  });
});
