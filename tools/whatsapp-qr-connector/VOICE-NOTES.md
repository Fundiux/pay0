# Notas de voz de Hugo

La captura requiere `captureGroups: true` y la ruta absoluta `voiceModelPath` en el
JSON del conector enrolado. El modelo multilingüe de faster-whisper debe estar
instalado en esa ruta y el intérprete de `pythonPath` debe tener
`faster-whisper==1.1.1`. La transcripción utiliza el modelo local en español.

El conector procesa notas recientes de grupos que el servidor asignó a Hugo.
Utiliza el texto para detectar un llamado por nombre o una mención de WhatsApp.
El audio se lee en memoria y únicamente se remite la transcripción de una nota
dirigida a Hugo. Las respuestas siguen las reglas de cada grupo. Las notas
recuperadas del historial quedan fuera de la transcripción.

El conector admite archivos de audio de hasta 2 MiB y notas de hasta 60
segundos. Cuando falla la transcripción, el conector registra un código y
continúa leyendo los mensajes.
