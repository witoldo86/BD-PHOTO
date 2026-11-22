class EventBus {
  constructor() {
    this.listeners = new Map();
  }

  on(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }

  emit(event, payload) {
    this.listeners.get(event)?.forEach(handler => {
      try { handler(payload); }
      catch (err) { console.error(`[eventBus] erreur dans "${event}"`, err); }
    });
  }

  // Émet un événement et attend la résolution de TOUS les handlers
  // async. Retourne le premier résultat non-null (permet à un
  // handler de "voter" un résultat, ex : { cancel: true }).
  // Utilisé par app.js pour bloquer la bascule d'espace tant que
  // l'auto-save n'a pas fini.
  async emitAsync(event, payload) {
    const handlers = this.listeners.get(event);
    if (!handlers) return null;
    const results = [];
    for (const handler of handlers) {
      try {
        results.push(await handler(payload));
      } catch (err) {
        console.error(`[eventBus] erreur async dans "${event}"`, err);
      }
    }
    return results.find(r => r != null) || null;
  }
}

export const eventBus = new EventBus();