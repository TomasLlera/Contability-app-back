const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Express reconoce un manejador de errores por sus 4 argumentos: `next` no se usa pero tiene que estar.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  // Archivo subido por encima del tope de su ruta (ver subirArchivo.js).
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `El archivo es demasiado grande (máximo ${err.maxMB} MB)` });
  }
  const status = err.statusCode || 500;
  const isProd = process.env.NODE_ENV === 'production';

  if (status >= 500) console.error(err);

  res.status(status).json({
    error: status < 500 || !isProd ? err.message : 'Error interno del servidor',
  });
}

module.exports = { asyncHandler, errorHandler };
