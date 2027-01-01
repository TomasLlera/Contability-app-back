const multer = require('multer');

// Recibe un archivo (campo "file") en memoria, con un tope en MB. Multer no dice en el error cuál era
// el tope: se lo agregamos para que errorHandler informe el de cada carga.
function subirArchivo(maxMB) {
  const recibir = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxMB * 1024 * 1024 } }).single('file');
  return (req, res, next) =>
    recibir(req, res, err => {
      if (err?.code === 'LIMIT_FILE_SIZE') err.maxMB = maxMB;
      next(err);
    });
}

module.exports = subirArchivo;
