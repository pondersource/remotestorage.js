<?php
// Takes the place of Nextcloud's .htaccess for PHP's built-in web server.
// rs.js cannot follow a redirect during WebFinger discovery, so the request
// has to reach index.php directly.
if (str_starts_with($_SERVER['REQUEST_URI'], '/.well-known/')) {
  $_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/index.php';
  $_SERVER['SCRIPT_FILENAME'] = $_SERVER['DOCUMENT_ROOT'] . '/index.php';
  chdir($_SERVER['DOCUMENT_ROOT']);
  require $_SERVER['SCRIPT_FILENAME'];
  return true;
}
return false;
