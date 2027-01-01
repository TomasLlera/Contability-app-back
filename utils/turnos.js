// Turnos para los pedidos que primero buscan y después crean: si dos corren a la vez, los dos
// ven que falta y lo crean dos veces.
// Viven en la memoria del proceso: alcanzan con una sola instancia del backend (ver docs/ARQUITECTURA.md).

const colas = new Map();

// Corre `tarea` cuando terminan las anteriores de la misma clave, hayan salido bien o mal.
function enTurno(clave, tarea) {
  const resultado = (colas.get(clave) || Promise.resolve()).then(tarea);
  const fin = resultado.then(
    () => {},
    () => {}
  );
  colas.set(clave, fin);
  fin.then(() => {
    if (colas.get(clave) === fin) colas.delete(clave);
  });
  return resultado;
}

const enCurso = new Set();

// Envuelve la ruta de una importación: mientras hay una en curso, las demás reciben un 409.
// El turno se libera cuando termina el trabajo, no cuando se corta la conexión: si alguien
// recarga la página, la importación sigue corriendo.
function unaImportacion(clave, ruta) {
  return async (req, res, next) => {
    if (enCurso.has(clave)) return res.status(409).json({ error: 'Ya hay una importación en curso' });
    enCurso.add(clave);
    try {
      await ruta(req, res, next);
    } catch (err) {
      next(err);
    } finally {
      enCurso.delete(clave);
    }
  };
}

module.exports = { enTurno, unaImportacion };
