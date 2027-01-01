// Revisa los datos de un backup antes de escribir nada: al reemplazar, una colección que no es una lista
// se borraría sin cargar nada. La usan la importación web y `npm run restore`.
// `nombres` son las colecciones conocidas: { Modelo: nombre para el mensaje }.
// Devuelve las colecciones conocidas que trae el backup.
function validarBackup(data, nombres) {
  if (!data || typeof data !== 'object') throw new Error('El backup tiene un formato inválido. No se modificó ningún dato.');
  const presentes = Object.keys(data).filter(k => Object.hasOwn(nombres, k));
  if (presentes.length === 0) throw new Error('El backup no contiene ninguna colección reconocida');
  const sinLista = presentes.filter(k => !Array.isArray(data[k]));
  if (sinLista.length > 0) {
    throw new Error(`El backup está dañado: no se pueden leer los datos de ${sinLista.map(k => nombres[k]).join(', ')}. No se modificó ningún dato.`);
  }
  return presentes;
}

module.exports = validarBackup;
