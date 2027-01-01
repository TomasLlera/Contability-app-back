// Texto del usuario usado dentro de una expresión regular: se escapa. Sin esto,
// "Frutas (A)" no coincidía consigo mismo, "*" rompía con 500 y un patrón como
// "(a+)+$" en la búsqueda forzaba backtracking sobre toda la colección.
const escaparRegex = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = { escaparRegex };
