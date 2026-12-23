// The admission gate's branches on fake connections. The shutdown e2e spec proves the same gate
// on the built API; this file reaches the one branch a running API shows only between the signal
// and the HTTP server's close: a request on a connection with no request running.
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createAdmissionGate } from './admission-gate';

function connection() {
  return { destroy: jest.fn(), destroySoon: jest.fn() };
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
    expect(running.response.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(sent.response.setHeader).not.toHaveBeenCalled();

    running.response.emit('close');
    expect(socket.destroySoon).not.toHaveBeenCalled(); // another answer still runs on it
    sent.response.emit('close');
    expect(socket.destroySoon).toHaveBeenCalledTimes(1);
  });
});
