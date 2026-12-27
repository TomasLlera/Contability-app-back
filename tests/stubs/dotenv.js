// En los tests nunca se lee el .env real: las variables las fija tests/env.js.
module.exports = {
  config: () => ({ parsed: {} }),
};
