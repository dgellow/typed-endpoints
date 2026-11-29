//! The generated client against a server of the fixture API.
//!
//! Run by `./scripts/test-rust`, once against the fixture's TypeScript
//! handlers and once against the generated axum server: `API_URL` says
//! where. Without a server there is nothing to run, so the tests are
//! ignored by a plain `cargo test`.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use typed_endpoints_rust_e2e::client_generated as api;

fn client() -> api::Client {
    let url = std::env::var("API_URL").expect("API_URL is not set; run ./scripts/test-rust");
    api::Client::new(&url)
}

/// A name no other test, run or note of the server uses.
fn unique(prefix: &str) -> String {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{now:x}-{count}")
}

fn note(title: &str, tags: &[&str]) -> api::NotesCreateBody {
    api::NotesCreateBody {
        title: title.to_owned(),
        tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
        pinned: None,
    }
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_note_is_created_read_replaced_and_deleted() {
    let client = client();
    let created = client
        .notes_create(&note(&unique("crud"), &["a"]))
        .await
        .expect("the note is created")
        .body;
    assert_eq!(created.likes, 0);
    assert_eq!(created.tags, ["a"]);
    // Not set in the request, absent in the response.
    assert_eq!(created.pinned, None);

    let read = client
        .notes_retrieve(&created.id)
        .await
        .expect("it is there");
    assert_eq!(read.body, created);

    let title = unique("replaced");
    let replaced = match client.notes_update(&created.id, &note(&title, &[])).await {
        Ok(api::NotesUpdateSuccess::Ok(replaced)) => replaced,
        other => panic!("expected the 200 of a replace, got {other:?}"),
    };
    assert_eq!(replaced.title, title);
    assert_eq!(replaced.tags, Vec::<String>::new());

    // A DELETE with a body, which the server reads.
    let reason = api::NotesDeleteBody {
        reason: "done with it".to_owned(),
    };
    let deleted = client
        .notes_delete(&created.id, &reason)
        .await
        .expect("it is deleted");
    assert_eq!(deleted.reason, "done with it");
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_declared_error_is_a_variant_with_its_body() {
    let client = client();
    let missing = unique("missing");
    match client.notes_retrieve(&missing).await {
        Err(api::NotesRetrieveError::NotFound(body)) => assert_eq!(body.id, missing),
        other => panic!("expected the declared 404, got {other:?}"),
    }

    // A title is taken once: the second note is the declared 409.
    let title = unique("taken");
    client
        .notes_create(&note(&title, &[]))
        .await
        .expect("the first note is created");
    match client.notes_create(&note(&title, &[])).await {
        Err(api::NotesCreateError::Conflict(body)) => assert_eq!(body.title, title),
        other => panic!("expected the declared 409, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn declared_headers_come_with_the_body_as_their_type() {
    let client = client();
    // The 201 says where the note is.
    let api::WithHeaders {
        body: created,
        headers: api::NotesCreateHeaders201 { location },
    } = client
        .notes_create(&note(&unique("located"), &[]))
        .await
        .expect("the note is created");
    assert_eq!(location, format!("/api/notes/{}", created.id));

    // The note has an ETag, the same until the note changes.
    let etag = |reply: api::NotesRetrieveReply| reply.headers.etag;
    let first = client
        .notes_retrieve(&created.id)
        .await
        .expect("it is there");
    assert_eq!(first.body, created);
    let first = etag(first);
    assert!(
        first.len() >= 2 && first.starts_with('"') && first.ends_with('"'),
        "{first}"
    );
    let again = client
        .notes_retrieve(&created.id)
        .await
        .expect("it is there");
    assert_eq!(etag(again), first);

    client
        .notes_likes_create(&created.id)
        .await
        .expect("the note is liked");
    let liked = client
        .notes_retrieve(&created.id)
        .await
        .expect("it is there");
    assert_eq!(liked.body.likes, 1);
    assert_ne!(etag(liked), first, "the ETag did not change");
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_declared_success_is_a_variant_of_its_own() {
    let client = client();
    // A PUT to an id that has no note creates it: the declared 201.
    let id = unique("upsert");
    let body = note("upserted", &["a"]);
    let created = client
        .notes_update(&id, &body)
        .await
        .expect("the note is created");
    let expected = api::Note {
        id: id.clone(),
        likes: 0,
        title: "upserted".to_owned(),
        tags: vec!["a".to_owned()],
        pinned: None,
    };
    assert_eq!(created, api::NotesUpdateSuccess::Created(expected.clone()));
    // The same PUT again replaces it: the 200 of the response.
    let replaced = client
        .notes_update(&id, &body)
        .await
        .expect("the note is replaced");
    assert_eq!(replaced, api::NotesUpdateSuccess::Ok(expected));
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_status_that_is_not_declared_is_another_error() {
    let client = client();
    let created = client
        .notes_create(&note(&unique("short"), &[]))
        .await
        .expect("the note is created")
        .body;
    // A reason shorter than the contract allows: a 400, which the DELETE
    // does not declare.
    let reason = api::NotesDeleteBody {
        reason: "no".to_owned(),
    };
    match client.notes_delete(&created.id, &reason).await {
        Err(api::NotesDeleteError::Other(api::Error::Status { status, body })) => {
            assert_eq!(status.as_u16(), 400);
            assert!(body.contains("reason"), "{body}");
        }
        other => panic!("expected a status that is not declared, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn pages_and_items_follow_the_cursor() {
    let client = client();
    let tag = unique("listed");
    let mut titles = Vec::new();
    for _ in 0..5 {
        let title = unique("page");
        client
            .notes_create(&note(&title, &[tag.as_str()]))
            .await
            .expect("the note is created");
        titles.push(title);
    }
    let query = api::NotesListQuery {
        tag: Some(vec![tag]),
        limit: 2,
        ..api::NotesListQuery::default()
    };

    let mut sizes = Vec::new();
    let mut pages = client.notes_list_pages(&query);
    while let Some(page) = pages.next().await.expect("the page is read") {
        sizes.push(page.items.len());
    }
    assert_eq!(sizes, [2, 2, 1]);

    let mut listed = Vec::new();
    let mut items = client.notes_list_items(&query);
    while let Some(item) = items.next().await.expect("the item is read") {
        listed.push(item.title);
    }
    listed.sort();
    titles.sort();
    assert_eq!(listed, titles);
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_path_parameter_is_encoded_and_cannot_name_another_path() {
    let client = client();
    let echoed = client
        .echo_retrieve("docs/q1 report.md")
        .await
        .expect("the path is echoed");
    assert_eq!(echoed.body.path, "docs/q1 report.md");
    assert_eq!(echoed.body.segments, ["docs", "q1 report.md"]);
    // The headers, read from their text into their types.
    assert_eq!(echoed.headers.x_segments, 2);
    assert!((echoed.headers.x_share - 0.5).abs() < f64::EPSILON);
    assert!(echoed.headers.x_nested);
    assert_eq!(echoed.headers.x_said, None);

    // Refused before a request is sent: the URL would be the list's.
    for id in ["..", ".", ""] {
        match client.notes_retrieve(id).await {
            Err(api::NotesRetrieveError::Other(api::Error::Request(_))) => {}
            other => panic!("expected {id:?} to be refused, got {other:?}"),
        }
    }
    assert!(matches!(
        client.echo_retrieve("../../admin").await,
        Err(api::Error::Request(_))
    ));
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn a_union_and_a_type_inside_itself_cross_the_wire() {
    let client = client();
    let circle = api::ShapesCreateBody {
        shape: api::ShapesCreateBodyShape::Circle(api::ShapesCreateBodyShapeCircle { radius: 2.0 }),
        from: "sketch".to_owned(),
        meta: api::ShapesCreateBodyMeta {
            data_id: "m1".to_owned(),
            class: None,
        },
        unit: api::ShapesCreateBodyUnit::Cm,
        note: None,
    };
    let answer = client
        .shapes_create(&circle)
        .await
        .expect("the shape is answered");
    assert_eq!(answer.kind, api::ShapesCreateResponseKind::Circle);
    assert_eq!(answer.meta, circle.meta);
    assert_eq!(answer.note, None);

    let leaf = |name: &str| api::TreesCreateBody {
        name: name.to_owned(),
        children: Vec::new(),
    };
    let tree = api::TreesCreateBody {
        name: "root".to_owned(),
        children: vec![
            leaf("a"),
            api::TreesCreateBody {
                name: "b".to_owned(),
                children: vec![leaf("c")],
            },
        ],
    };
    let measured = client
        .trees_create(&tree)
        .await
        .expect("the tree is answered");
    assert_eq!(measured.depth, 3);
    assert_eq!(measured.root, tree);
}

#[tokio::test]
#[ignore = "needs a server: run by ./scripts/test-rust"]
async fn request_headers_are_an_argument_of_their_type() {
    let headers = api::WhoamiListRequestHeaders {
        authorization: "Bearer abc".to_owned(),
        x_attempt: 3,
        x_trace_id: None,
    };
    let mine = client()
        .whoami_list(&headers)
        .await
        .expect("the call succeeds");
    assert_eq!(
        mine,
        api::WhoamiListResponse {
            token: "abc".to_owned(),
            attempt: 3,
            trace_id: None,
        }
    );

    // The header of the call in place of the HTTP client's, whatever the
    // case of its name.
    let mut defaults = reqwest::header::HeaderMap::new();
    defaults.insert(
        "Authorization",
        reqwest::header::HeaderValue::from_static("Bearer of-the-client"),
    );
    let http = reqwest::Client::builder()
        .default_headers(defaults)
        .build()
        .expect("the HTTP client is built");
    let url = std::env::var("API_URL").expect("API_URL is not set; run ./scripts/test-rust");
    let mine = api::Client::with_http(&url, http)
        .whoami_list(&headers)
        .await
        .expect("the call succeeds");
    assert_eq!(mine.token, "abc");
}
