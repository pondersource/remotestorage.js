# Sharing data with others

The RS protocol is first and foremost a solution for _personal_ data storage,
as opposed to _collaborative_ data storage. This means that usually only the
owner of a storage account will be able to write data to it.

However, it is possible to share data with other people by storing it in the
special `public/` directory.

## How it works

Any documents whose path starts with `public/` can be accessed by anyone with
knowledge of the URL and without an access token. However, this is not the case
for directory listings, which are only available for authorized requests.

When your app [claims access](../getting-started/initialize-and-configure.html#claiming-access)
to a category, let's say `bookmarks`, the access token received when the user
authorizes the app to access their storage is automatically valid for both
paths starting with `bookmarks/` as well as `public/bookmarks/`.

## In your app

When using [data modules](../data-modules/) for reading and writing data, which
is the recommended way, your module is automatically initialized with both a
private and a public client instance.

Simply use `publicClient.storeObject()` or `publicClient.storeFile()` to store
data in the public category.

However, if you use an ad-hoc client via the
[scope](../getting-started/read-and-write-data.html#quick-and-dirty-creating-a-client-via-scope)
method, then you need to initialize it with the correct public path/scope.

In order to get the full public URL of a document, e.g. to offer it to the user
to share with others, you can use the
[getItemURL()](../api/baseclient/classes/BaseClient.html#getitemurl) function.

::: tip
For the Dropbox backend, the returned URL is an HTML preview page by default;
see
[Dropbox and Google Drive → Sharing public files via Dropbox](../dropbox-and-google-drive#sharing-public-files-via-dropbox)
for how to convert it to a raw file URL, depending on your use case.
:::

## Reading what someone else shared

Two people can use an app together while each keeps their data in their own
storage. Each one writes only to their own storage, and reads the other
person's document through its address:

```js
const { ok, reason } = remoteStorage.canShare();
if (!ok) { showMessage(reason); return; }

// Alice stores the document, and sends the address to Bob
await publicClient.storeObject('game', 'games/42', game);
const address = await publicClient.share('games/42');

// Bob opens it, without needing an account on Alice's storage
const shared = RemoteStorage.openShared(address);
const file = await shared.get(); // undefined if there is no document (yet)

// ... and follows the changes Alice makes
const stop = shared.onChange(file => {
  if (file) { showGame(validate(JSON.parse(file.data))); }
}, { interval: 5000, onError: console.warn });
```

The address stays the same when the document is overwritten, so it only has to
be exchanged once. Changes are found by checking regularly, not while the page
is hidden, and less often while checks fail. If you show a message in
`onError`, pass `onSuccess` too and remove the message there: it is called after
every successful check, also when the document did not change.

::: warning
The document is written by someone else, who can put anything in it. Always
validate it before using it, and never insert it into a page as HTML. Also ask
the user before opening an address that arrived in a link.
:::

`openShared()` sends no cookies, tokens or referrer. The owner of the storage
does see the IP address of whoever reads the document. Documents over 10 MB are
refused, unless you pass a larger `maxSize` in bytes as an option.

Which storage the *owner* of the document uses determines if this works. The
reader can use any storage, or none.

| Owner's storage | `canShare()` |
| --- | --- |
| remoteStorage | Yes. The document is uploaded by the next sync, so also when it was stored offline. |
| Solid | Yes, if the pod lets the app make the document public. Storing it needs a connection. |
| Dropbox, Google Drive | Not yet. `getItemURL()` gives a link for people to open, but reading those from another app has not been verified. |
| LWS, SAI | Not yet. |
| OneDrive, NextGraph, Atomic | No. Documents stay private. |

## Additional considerations

Public documents can only be accessed by people or machines who know the URL.
Thus, it is generally possible to share documents or files only with select
people by using a long, unique, and unguessable path.

Nevertheless, for use cases that require maximum privacy and security, the
document should be encrypted on the client side. Apps which do this usually use
a URL hash parameter for adding the encryption secret to the shared URL and
then extract it from there when opened with such a URL.

On the other hand, if unrestricted public access is desired, you can
standardize a document path/URL so that anyone can find it when given even
just a user address.

Furthermore, if you want to enable sharing a collection of documents all at
once, then your public URL may even point to a document that functions as an
index for other public documents.

::: tip
The building blocks for sharing data with RS may be very simple, but with a bit
of creativity, there are a surprising number of solutions you can implement on
top of these.
:::
