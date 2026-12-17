export class GatewayPool {
  constructor({ gateways, strategy = 'least-active', maxConcurrent = 1 } = {}) {
    this.gateways = gateways || [];
    this.strategy = strategy;
    this.maxConcurrent = maxConcurrent;
    this.active = new Map();
    this.cursor = 0;
  }

  reserve({ callerId }) {
    const eligible = this.gateways.filter(g =>
      g.enabled && g.healthy && g.registered && g.provisionedCallerId === callerId &&
      (this.active.get(g.name) || 0) < (g.maxConcurrent || this.maxConcurrent)
    );
    if (!eligible.length) throw new Error('No registered SIPUP line is authorized for this caller ID');
    let selected;
    if (this.strategy === 'round-robin') {
      selected = eligible[this.cursor % eligible.length];
      this.cursor++;
    } else {
      selected = eligible.sort((a, b) => (this.active.get(a.name) || 0) - (this.active.get(b.name) || 0))[0];
    }
    this.active.set(selected.name, (this.active.get(selected.name) || 0) + 1);
    let released = false;
    return {
      gateway: selected,
      release: () => {
        if (released) return;
        released = true;
        this.active.set(selected.name, Math.max(0, (this.active.get(selected.name) || 1) - 1));
      }
    };
  }

  snapshot() {
    return this.gateways.map(g => ({
      name: g.name, enabled: !!g.enabled, healthy: !!g.healthy,
      registered: !!g.registered, active: this.active.get(g.name) || 0,
      maxConcurrent: g.maxConcurrent || this.maxConcurrent
    }));
  }
}
