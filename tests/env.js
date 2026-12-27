// Carga env vars antes de cualquier require de la app.
// Se fijan todas las que usa el código para que nada salga del .env real ni de la
// shell (dotenv además está reemplazado por tests/stubs/dotenv.js).
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-of-at-least-32-characters-long';
process.env.MONGODB_URI = 'mongodb://placeholder/test'; // será reemplazado por mongodb-memory-server
process.env.LOG_LEVEL = 'silent';
process.env.PORT = '';
process.env.ALLOWED_ORIGINS = '';
process.env.ADMIN_USER = '';
process.env.ADMIN_PASSWORD = '';
// Vacía: ningún test puede mandar un email real por Resend.
process.env.RESEND_API_KEY = '';
process.env.APP_TZ = '';
process.env.CAJA_ARRASTRE_MANUAL_DESDE = '';
